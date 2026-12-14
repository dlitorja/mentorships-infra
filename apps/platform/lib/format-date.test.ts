import { describe, expect, it } from "vitest";
import {
  dateInputToUtcMillis,
  formatAccessReviewDate,
  toDateInputValue,
} from "./format-date";

describe("formatAccessReviewDate", () => {
  // 2026-12-04T00:00:00Z is the value produced by <input type="date">.
  const utcMidnight = Date.UTC(2026, 11, 4);

  it("renders the stored UTC date, not the runtime-local date", () => {
    // A browser in UTC-5 would show 12/3 for this instant. The default must
    // stay on the stored date regardless of the test process timezone.
    expect(formatAccessReviewDate(utcMidnight)).toBe("Dec 4, 2026");
    expect(formatAccessReviewDate("2026-12-04T00:00:00.000Z")).toBe("Dec 4, 2026");
  });

  it("supports an explicit timezone without changing the value", () => {
    // This is the bug being avoided, not the desired display: if a caller
    // explicitly asks for Pacific, midnight UTC is still Dec 3 locally.
    expect(formatAccessReviewDate(utcMidnight, "America/Los_Angeles")).toBe(
      "Dec 3, 2026"
    );
    expect(formatAccessReviewDate(utcMidnight, "UTC")).toBe("Dec 4, 2026");
  });

  it("returns an em dash for missing or invalid values", () => {
    expect(formatAccessReviewDate(null)).toBe("—");
    expect(formatAccessReviewDate(undefined)).toBe("—");
    expect(formatAccessReviewDate("not-a-date")).toBe("—");
    expect(formatAccessReviewDate(Number.NaN)).toBe("—");
  });

  it("accepts a Date and a date-only string", () => {
    expect(formatAccessReviewDate(new Date(utcMidnight))).toBe("Dec 4, 2026");
    expect(formatAccessReviewDate("2026-12-04")).toBe("Dec 4, 2026");
  });
});

describe("date input helpers", () => {
  it("round-trips a UTC date through the input format", () => {
    const ms = Date.UTC(2026, 11, 4);
    expect(toDateInputValue(ms)).toBe("2026-12-04");
    expect(dateInputToUtcMillis("2026-12-04")).toBe(ms);
  });

  it("does not shift the date in a negative-offset timezone", () => {
    const originalTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      // The storage value is UTC midnight; the input must still read 12/04.
      expect(toDateInputValue(Date.UTC(2026, 11, 4))).toBe("2026-12-04");
      expect(dateInputToUtcMillis("2026-12-04")).toBe(Date.UTC(2026, 11, 4));
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  it("rejects empty and impossible dates", () => {
    expect(dateInputToUtcMillis("")).toBeNull();
    expect(dateInputToUtcMillis(null)).toBeNull();
    expect(dateInputToUtcMillis("2026-02-31")).toBeNull();
    expect(dateInputToUtcMillis("12/04/2026")).toBeNull();
  });

  it("returns an empty input value for missing dates", () => {
    expect(toDateInputValue(null)).toBe("");
    expect(toDateInputValue("nope")).toBe("");
  });
});
