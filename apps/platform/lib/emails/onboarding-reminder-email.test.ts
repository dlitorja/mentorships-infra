import { describe, expect, it } from "vitest";
import { buildOnboardingReminderEmail } from "./onboarding-reminder-email";

const base = {
  studentName: "Ada",
  studentEmail: "ada@example.com",
  onboardingId: "onb_1",
  questionnaireUrl: "https://example.com/q",
  reminderNumber: 2,
  maxReminders: 3,
};

describe("buildOnboardingReminderEmail", () => {
  it("promises the saved draft for the draft-inactivity path", () => {
    const email = buildOnboardingReminderEmail(base);
    expect(email.text).toContain("your draft is still saved");
    expect(email.html).toContain("your draft is still saved");
  });

  it("does not promise a draft when the student never started", () => {
    const email = buildOnboardingReminderEmail({ ...base, hasDraft: false });
    expect(email.text).not.toContain("draft is still saved");
    expect(email.html).not.toContain("draft is still saved");
    expect(email.text).toContain("you haven't started yet");
  });
});
