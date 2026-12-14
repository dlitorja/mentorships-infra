import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NeetoCalApiError, neetoFetch } from "./client";

const mockFetch = vi.fn();

describe("NeetoCal client retry policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", mockFetch);
    vi.stubEnv("NEETOCAL_SUBDOMAIN", "example");
    vi.stubEnv("NEETOCAL_API_KEY", "test_key");
    vi.stubEnv("NEETOCAL_WEBHOOK_SECRET", "whsec_test");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("retries a 5xx GET (idempotent read)", async () => {
    mockFetch.mockResolvedValue(new Response("upstream", { status: 500 }));

    await expect(neetoFetch("/meetings/sid/slots")).rejects.toBeInstanceOf(
      NeetoCalApiError
    );
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 5xx POST (vendor write)", async () => {
    mockFetch.mockResolvedValue(new Response("upstream", { status: 500 }));

    await expect(
      neetoFetch("/bookings", { method: "POST", body: { meeting_slug: "x" } })
    ).rejects.toBeInstanceOf(NeetoCalApiError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 429 PATCH (vendor write)", async () => {
    mockFetch.mockResolvedValue(new Response("slow down", { status: 429 }));

    await expect(
      neetoFetch("/bookings/bk_1", { method: "PATCH", body: { status: "cancelled" } })
    ).rejects.toMatchObject({ status: 429 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry a network error on a write", async () => {
    mockFetch.mockRejectedValue(new TypeError("network down"));

    await expect(
      neetoFetch("/bookings", { method: "POST", body: {} })
    ).rejects.toBeInstanceOf(NeetoCalApiError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
