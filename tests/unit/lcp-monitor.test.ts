import { describe, expect, it } from "vitest";
import {
  DEFAULT_LCP_ALERT_THRESHOLD_MS,
  DEFAULT_LCP_TARGETS,
  LCP_GOOD_MS,
  buildPageSpeedUrl,
  classifyLcp,
  effectiveLcp,
  evaluateLcp,
  extractLcpResult,
  parseMonitorUrls,
  resolveScheduledAt,
} from "../../src/trigger/lib/lcp";

const PSI_PAYLOAD = {
  loadingExperience: {
    metrics: {
      LARGEST_CONTENTFUL_PAINT_MS: {
        percentile: 3200,
        category: "AVERAGE",
      },
    },
  },
  lighthouseResult: {
    audits: {
      "largest-contentful-paint": {
        numericValue: 2875.43,
        displayValue: "2.9 s",
      },
    },
    categories: {
      performance: { score: 0.72 },
    },
  },
};

describe("lcp monitor helpers", () => {
  it("falls back to the mentorships apex when no override is set", () => {
    expect([...DEFAULT_LCP_TARGETS]).toEqual([
      "https://mentorships.huckleberry.art/",
    ]);
    expect(parseMonitorUrls(undefined)).toEqual([...DEFAULT_LCP_TARGETS]);
    expect(parseMonitorUrls("  ")).toEqual([...DEFAULT_LCP_TARGETS]);
  });

  it("defaults the alert threshold to the Core Web Vitals good boundary", () => {
    expect(DEFAULT_LCP_ALERT_THRESHOLD_MS).toBe(LCP_GOOD_MS);
    expect(DEFAULT_LCP_ALERT_THRESHOLD_MS).toBe(2500);
  });

  it("dedupes overrides and rejects invalid or non-http URLs", () => {
    expect(
      parseMonitorUrls(
        "https://mentorships.huckleberry.art/, https://mentorships.huckleberry.art/",
      ),
    ).toEqual(["https://mentorships.huckleberry.art/"]);
    expect(() => parseMonitorUrls("not a url")).toThrow(/invalid URL/);
    expect(() => parseMonitorUrls("ftp://example.com")).toThrow(/http\(s\)/);
  });

  it("builds the PSI request with key, strategy and performance category", () => {
    const url = new URL(
      buildPageSpeedUrl({
        url: "https://example.com/",
        apiKey: "test-key",
        strategy: "mobile",
      }),
    );
    expect(url.origin).toBe("https://www.googleapis.com");
    expect(url.pathname).toBe("/pagespeedonline/v5/runPagespeed");
    expect(url.searchParams.get("url")).toBe("https://example.com/");
    expect(url.searchParams.get("key")).toBe("test-key");
    expect(url.searchParams.get("strategy")).toBe("mobile");
    expect(url.searchParams.get("category")).toBe("performance");
  });

  it("extracts lab, field and score values and tolerates missing sections", () => {
    const result = extractLcpResult(
      "https://example.com/",
      "mobile",
      PSI_PAYLOAD,
    );
    expect(result).toMatchObject({
      labLcpMs: 2875.43,
      labDisplayValue: "2.9 s",
      fieldLcpMs: 3200,
      fieldCategory: "AVERAGE",
      performanceScore: 72,
    });

    const empty = extractLcpResult("https://example.com/", "mobile", {});
    expect(empty).toMatchObject({
      labLcpMs: null,
      fieldLcpMs: null,
      performanceScore: null,
    });
  });

  it("classifies the CWV boundaries inclusively", () => {
    expect(classifyLcp(null)).toBe("unknown");
    expect(classifyLcp(2500)).toBe("good");
    expect(classifyLcp(2501)).toBe("needs-improvement");
    expect(classifyLcp(4000)).toBe("needs-improvement");
    expect(classifyLcp(4001)).toBe("poor");
  });

  it("prefers field data over lab data", () => {
    const result = extractLcpResult("https://example.com/", "mobile", PSI_PAYLOAD);
    expect(effectiveLcp(result)).toEqual({ ms: 3200, source: "field" });

    const labOnly = extractLcpResult("https://example.com/", "mobile", {
      lighthouseResult: PSI_PAYLOAD.lighthouseResult,
    });
    expect(effectiveLcp(labOnly)).toEqual({ ms: 2875.43, source: "lab" });
  });

  it("reports regressions above the threshold and separates unknown data", () => {
    const poor = extractLcpResult("https://slow.example/", "mobile", PSI_PAYLOAD);
    const good = extractLcpResult("https://fast.example/", "mobile", {
      lighthouseResult: {
        audits: { "largest-contentful-paint": { numericValue: 1800 } },
      },
    });
    const noData = extractLcpResult("https://new.example/", "mobile", {});

    const { regressions, unknown } = evaluateLcp([poor, good, noData], 3000);
    expect(regressions).toHaveLength(1);
    expect(regressions[0]).toMatchObject({
      url: "https://slow.example/",
      effectiveLcpMs: 3200,
      source: "field",
      rating: "needs-improvement",
      thresholdMs: 3000,
    });
    expect(unknown).toEqual([noData]);
  });
});


describe("resolveScheduledAt", () => {
  it("falls back to now for a manual trigger with no payload", () => {
    const before = Date.now();
    const iso = resolveScheduledAt(undefined);
    expect(Date.parse(iso)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(iso)).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("preserves a Date timestamp from a schedule payload", () => {
    expect(
      resolveScheduledAt({ timestamp: new Date("2026-12-12T06:00:00.000Z") }),
    ).toBe("2026-12-12T06:00:00.000Z");
  });

  it("accepts a string timestamp and never returns an invalid date", () => {
    expect(resolveScheduledAt({ timestamp: "2026-12-12T06:00:00.000Z" })).toBe(
      "2026-12-12T06:00:00.000Z",
    );
    expect(Number.isNaN(Date.parse(resolveScheduledAt({ timestamp: "nope" })))).toBe(
      false,
    );
  });
});
