/**
 * PostHog feature flag keys used by the platform.
 *
 * Keep the key stable: it is created in the PostHog dashboard under the
 * mentorships-infra project. A false/undefined value must always be safe.
 */
export const POSTHOG_FLAGS = {
  /**
   * A small explanatory line under the dashboard's "Your Instructors" card.
   * Safe to roll out gradually: it is copy only and does not change access,
   * billing, or fulfilment.
   */
  dashboardInstructorListHint: "dashboard-instructor-list-hint",

  /**
   * NeetoCal integration phases. Each is a separate PostHog flag so a phase
   * can be enabled in staging (default on) while production defaults off.
   * Every write path also requires the NEETOCAL_* environment kill switch.
   */
  neetocalP1Scaffold: "neetocal-p1-scaffold",
  neetocalSync: "neetocal-sync",
  neetocalBookingWrite: "neetocal-booking-write",
  neetocalBookingRead: "neetocal-booking-read",
  neetocalWebhooks: "neetocal-webhooks",
  neetocalBookingEnabled: "neetocal-booking-enabled",
} as const;
