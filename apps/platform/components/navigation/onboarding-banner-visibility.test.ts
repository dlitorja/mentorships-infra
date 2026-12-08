import { describe, expect, it } from "vitest";
import { shouldShowOnboardingBanner } from "./onboarding-banner-visibility";

describe("shouldShowOnboardingBanner", () => {
  it("hides the global banner on the dashboard", () => {
    expect(shouldShowOnboardingBanner("/dashboard")).toBe(false);
    expect(shouldShowOnboardingBanner("/dashboard/")).toBe(false);
    expect(shouldShowOnboardingBanner("/dashboard/instructor")).toBe(false);
  });

  it("hides the global banner on the onboarding funnel", () => {
    expect(shouldShowOnboardingBanner("/onboarding")).toBe(false);
    expect(
      shouldShowOnboardingBanner("/onboarding/abc/questionnaire")
    ).toBe(false);
  });

  it("hides the global banner on the instructors roster", () => {
    expect(shouldShowOnboardingBanner("/instructors")).toBe(false);
    expect(shouldShowOnboardingBanner("/instructors/peter-mohrbacher")).toBe(
      false
    );
  });

  it("keeps the banner everywhere else", () => {
    expect(shouldShowOnboardingBanner("/workspace")).toBe(true);
    expect(shouldShowOnboardingBanner("/workspace/abc")).toBe(true);
    expect(shouldShowOnboardingBanner("/calendar")).toBe(true);
    expect(shouldShowOnboardingBanner("/sessions")).toBe(true);
    expect(shouldShowOnboardingBanner("/instructor/dashboard")).toBe(true);
  });

  it("keeps the existing behavior when no path is supplied", () => {
    expect(shouldShowOnboardingBanner(undefined)).toBe(true);
    expect(shouldShowOnboardingBanner(null)).toBe(true);
  });
});
