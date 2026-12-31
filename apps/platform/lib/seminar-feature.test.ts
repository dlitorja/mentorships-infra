import { describe, expect, it } from "vitest";
import { isSeminarMvpEnabled, SEMINAR_MVP_ENABLED_FLAG } from "./seminar-feature";

describe("seminar feature flag", () => {
  it("is enabled only for the exact string true", () => {
    expect(SEMINAR_MVP_ENABLED_FLAG).toBe("SEMINAR_MVP_ENABLED");
    expect(isSeminarMvpEnabled({ SEMINAR_MVP_ENABLED: "true" })).toBe(true);
    expect(isSeminarMvpEnabled({ SEMINAR_MVP_ENABLED: "TRUE" })).toBe(false);
    expect(isSeminarMvpEnabled({ SEMINAR_MVP_ENABLED: "1" })).toBe(false);
    expect(isSeminarMvpEnabled({ SEMINAR_MVP_ENABLED: "false" })).toBe(false);
    expect(isSeminarMvpEnabled({})).toBe(false);
  });
});
