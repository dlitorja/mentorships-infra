import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";

const mocks = vi.hoisted(() => {
  class MockApiError extends Error {
    status: number;
    code?: string;
    retryable: boolean;
    details?: unknown;

    constructor(
      message: string,
      options: {
        status: number;
        code?: string;
        retryable?: boolean;
        details?: unknown;
      }
    ) {
      super(message);
      this.name = "ApiError";
      this.status = options.status;
      this.code = options.code;
      this.retryable = options.retryable === true;
      this.details = options.details;
    }
  }

  return {
    turnstileProps: {
      current: null as Record<string, unknown> | null,
    },
    turnstileHandle: {
      reset: vi.fn(),
      execute: vi.fn(),
      getResponse: vi.fn(),
      getResponsePromise: vi.fn(),
      render: vi.fn(),
      remove: vi.fn(),
      isExpired: vi.fn(),
    },
    dropzone: {
      current: null as
        | { onDrop?: (files: File[]) => Promise<void> }
        | null,
    },
    initiateUpload: vi.fn(),
    completeUpload: vi.fn(),
    abortUpload: vi.fn(),
    ApiError: MockApiError,
  };
});

vi.mock("@marsidev/react-turnstile", async () => {
  const ReactModule = await import("react");
  const Turnstile = ReactModule.forwardRef(function MockTurnstile(
    props: Record<string, unknown>,
    ref: React.ForwardedRef<unknown>
  ) {
    mocks.turnstileProps.current = props;
    ReactModule.useImperativeHandle(ref, () => mocks.turnstileHandle);
    return ReactModule.createElement("div", {
      "data-testid": "turnstile-widget",
    });
  });
  return { Turnstile };
});

vi.mock("react-dropzone", () => ({
  useDropzone: (options: unknown) => {
    mocks.dropzone.current = options as {
      onDrop: (files: File[]) => Promise<void>;
    };
    return {
      getRootProps: () => ({}),
      getInputProps: () => ({}),
      isDragActive: false,
      isDragReject: false,
    };
  },
}));

vi.mock("@/lib/api", () => ({
  initiateUpload: mocks.initiateUpload,
  completeUpload: mocks.completeUpload,
  abortUpload: mocks.abortUpload,
  ApiError: mocks.ApiError,
}));

vi.mock("@mentorships/storage", () => ({
  MAX_MULTIPART_UPLOAD_BYTES: 20 * 1024 * 1024 * 1024,
}));

import { UploadZone } from "../upload-zone";

const INITIATE_RESPONSE = {
  fileId: "file-1",
  uploadId: "upload-1",
  key: "videos/file-1/Holiday_Ad_-_Vertical_03.mp4",
  partSize: 20,
  partCount: 1,
  presignedUrls: ["https://b2.example/part-1"],
};

function emitTurnstileSuccess(token: string): void {
  const handler = mocks.turnstileProps.current?.onSuccess as
    | ((token: string) => void)
    | undefined;
  handler?.(token);
}

function emitTurnstileError(code: string): void {
  const handler = mocks.turnstileProps.current?.onError as
    | ((code: string) => void)
    | undefined;
  handler?.(code);
}

async function dropFile(
  onBatchComplete: (result: { hadError: boolean }) => void = vi.fn()
): Promise<void> {
  render(<UploadZone onBatchComplete={onBatchComplete} />);
  const file = new File(["video-bytes"], "Holiday Ad - Vertical 03.mp4", {
    type: "video/mp4",
  });
  await act(async () => {
    await mocks.dropzone.current?.onDrop?.([file]);
  });
}

/** Flush the uploadFile promise chain (token -> initiate -> PUT -> complete). */
async function flushAsyncWork(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("UploadZone Turnstile failure handling", () => {
  let uuidCounter = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    uuidCounter = 0;
    vi.stubGlobal("crypto", {
      randomUUID: () => `test-id-${(uuidCounter += 1)}`,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => null },
      })
    );

    mocks.turnstileProps.current = null;
    mocks.dropzone.current = null;
    mocks.turnstileHandle.reset.mockReset();
    mocks.turnstileHandle.execute.mockReset();
    mocks.initiateUpload.mockReset();
    mocks.completeUpload.mockReset();
    mocks.abortUpload.mockReset();
    mocks.completeUpload.mockResolvedValue(undefined);
    mocks.abortUpload.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps the error on screen and retries with a brand-new token", async () => {
    mocks.initiateUpload.mockResolvedValue(INITIATE_RESPONSE);
    const onBatchComplete = vi.fn();

    await dropFile(onBatchComplete);
    expect(mocks.turnstileHandle.execute).toHaveBeenCalledTimes(1);

    // Exhaust the retry budget with the generic 600* failure.
    await act(async () => {
      emitTurnstileError("600010");
    });
    await advance(1_000);
    await act(async () => {
      emitTurnstileError("600010");
    });
    await advance(2_000);
    await act(async () => {
      emitTurnstileError("600010");
    });
    await flushAsyncWork();

    // The failure is persisted in the row (no navigation away) and the user
    // is told what happened plus how to recover.
    expect(screen.getByText("Upload failed")).toBeTruthy();
    expect(screen.getByText(/600010/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /retry upload/i })
    ).toBeTruthy();
    expect(onBatchComplete).toHaveBeenCalledWith({ hadError: true });
    expect(mocks.initiateUpload).not.toHaveBeenCalled();

    // Retry must reset + execute the widget again, then use the new token.
    fireEvent.click(screen.getByRole("button", { name: /retry upload/i }));
    expect(mocks.turnstileHandle.execute).toHaveBeenCalledTimes(4);

    await act(async () => {
      emitTurnstileSuccess("fresh-token-after-retry");
    });
    await flushAsyncWork();

    expect(mocks.initiateUpload).toHaveBeenCalledTimes(1);
    expect(mocks.initiateUpload.mock.calls[0]?.[4]).toBe(
      "fresh-token-after-retry"
    );
    expect(mocks.completeUpload).toHaveBeenCalledTimes(1);
    expect(onBatchComplete).toHaveBeenLastCalledWith({ hadError: false });
  });

  it("re-challenges and retries initiate when the server rejects a token as retryable", async () => {
    mocks.initiateUpload
      .mockRejectedValueOnce(
        new mocks.ApiError("Turnstile verification failed", {
          status: 401,
          code: "turnstile-verification-failed",
          retryable: true,
          details: { turnstileErrorCodes: ["timeout-or-duplicate"] },
        })
      )
      .mockResolvedValueOnce(INITIATE_RESPONSE);
    const onBatchComplete = vi.fn();

    await dropFile(onBatchComplete);

    await act(async () => {
      emitTurnstileSuccess("token-1");
    });
    await flushAsyncWork();

    // The rejected token must not be reused: a second challenge is started.
    expect(mocks.turnstileHandle.execute).toHaveBeenCalledTimes(2);

    await act(async () => {
      emitTurnstileSuccess("token-2");
    });
    await flushAsyncWork();

    expect(mocks.initiateUpload).toHaveBeenCalledTimes(2);
    const tokens = mocks.initiateUpload.mock.calls.map((call) => call[4]);
    expect(tokens).toEqual(["token-1", "token-2"]);
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(mocks.completeUpload).toHaveBeenCalledTimes(1);
    expect(onBatchComplete).toHaveBeenCalledWith({ hadError: false });
  });

  it("does not loop when the server reports a non-retryable verification failure", async () => {
    mocks.initiateUpload.mockRejectedValueOnce(
      new mocks.ApiError("Turnstile verification failed", {
        status: 401,
        code: "turnstile-verification-failed",
        retryable: false,
        details: { turnstileErrorCodes: ["invalid-input-secret"] },
      })
    );
    const onBatchComplete = vi.fn();

    await dropFile(onBatchComplete);
    await act(async () => {
      emitTurnstileSuccess("token-1");
    });
    await flushAsyncWork();

    expect(mocks.initiateUpload).toHaveBeenCalledTimes(1);
    expect(mocks.turnstileHandle.execute).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Upload failed")).toBeTruthy();
    expect(screen.getByText(/invalid-input-secret/)).toBeTruthy();
    expect(screen.getByText(/contact support/i)).toBeTruthy();
    expect(onBatchComplete).toHaveBeenCalledWith({ hadError: true });
  });

  it("keeps the batch successful after a retry clicked while the failed attempt is still aborting", async () => {
    mocks.initiateUpload.mockResolvedValue(INITIATE_RESPONSE);
    // First part upload fails deterministically; the retry's part upload
    // succeeds. `abortUpload` never resolves, so the failed attempt is still
    // awaiting B2 cleanup when the user clicks Retry.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        headers: { get: () => null },
      })
      .mockResolvedValue({ ok: true, headers: { get: () => null } });
    vi.stubGlobal("fetch", fetchMock);
    mocks.abortUpload.mockReturnValue(new Promise(() => {}));

    const onBatchComplete = vi.fn();
    await dropFile(onBatchComplete);
    await act(async () => {
      emitTurnstileSuccess("token-1");
    });
    await flushAsyncWork();

    fireEvent.click(screen.getByRole("button", { name: /retry upload/i }));
    await act(async () => {
      emitTurnstileSuccess("token-2");
    });
    await flushAsyncWork();

    expect(mocks.completeUpload).toHaveBeenCalledTimes(1);
    expect(onBatchComplete).toHaveBeenLastCalledWith({ hadError: false });
  });

  it("does not flag a cancel during verification as a batch failure", async () => {
    const onBatchComplete = vi.fn();
    await dropFile(onBatchComplete);

    // The row is still "Verifying" and the challenge is pending.
    fireEvent.click(screen.getByTitle("Cancel"));

    await act(async () => {
      emitTurnstileError("600010");
    });
    await advance(1_000);
    await act(async () => {
      emitTurnstileError("600010");
    });
    await advance(2_000);
    await act(async () => {
      emitTurnstileError("600010");
    });
    await flushAsyncWork();

    expect(onBatchComplete).toHaveBeenLastCalledWith({ hadError: false });
  });
});
