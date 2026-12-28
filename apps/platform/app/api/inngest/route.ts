import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import {
  processStripeCheckout,
  processStripeRefund,
  processStripeFailedPayment,
  processPayPalCheckout,
  processPayPalRefund,
} from "@/inngest/functions/payments";
import { onboardingFlow, adminOnboardingFlow } from "@/inngest/functions/onboarding";
import { adminOnboardingStaleDigestFlow } from "@/inngest/functions/admin-onboarding-stale-digest";
import { syncInstructorInventoryToConvex } from "@/inngest/functions/inventory-sync";
import { linkClerkUserToSessionPacks } from "@/inngest/functions/clerk-user-linking";
import { handleClerkUserCreated, handleClerkUserUpdated } from "@/inngest/functions/clerk-user-instructor-lifecycle";
import { handleClerkUserDeleted } from "@/inngest/functions/clerk-user-deleted";
import { migrateGuestSessionPacks } from "@/inngest/functions/migrate-guest-session-packs";
import { onboardingQuestionnaireReminders } from "@/inngest/functions/onboarding-questionnaire-reminders";
import { onboardingQuestionnaireSubmittedNotification } from "@/inngest/functions/onboarding-questionnaire-submitted-notification";
import { kajabiInboxSync } from "@/inngest/functions/kajabi-inbox-sync";
import { onboardingFollowUps } from "@/inngest/functions/onboarding-follow-ups";
import {
  supportInboxShadowDigest,
  supportInboxShadowPoll,
} from "@/inngest/functions/support-inbox-shadow";

// Export all functions for Inngest to serve
export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    // Payment processing - Core Stripe/PayPal flow (Convex-based)
    processStripeCheckout,
    processStripeRefund,
    processStripeFailedPayment,
    processPayPalCheckout,
    processPayPalRefund,
    // Onboarding - triggered after successful purchase (Convex-based)
    onboardingFlow,
    // Admin onboarding - live Resend + Discord handler (PR 3)
    adminOnboardingFlow,
    // Daily stale invite digest - releases placeholder seats after 13 days (PR 3)
    adminOnboardingStaleDigestFlow,
    // PR 12 PR 4b: hourly questionnaire-reminder cron
    onboardingQuestionnaireReminders,
    // HUC-95: notify assigned instructor(s) when a student
    // submits their questionnaire (event-driven; bridges
    // from `onboardingQuestionnaireActions`).
    onboardingQuestionnaireSubmittedNotification,
    // Kajabi email intake: polls Resend for purchase confirmations and
    // queues them for admin review (no Kajabi webhooks on the current plan).
    kajabiInboxSync,
    // Tech Queue #55 support inbox alerting shadow: 15m read-only poll +
    // daily gated digest seam; default-off kill switch before any network.
    supportInboxShadowPoll,
    supportInboxShadowDigest,
    // Onboarding follow-ups: 48h/5d student nudges, 7d admin check-in,
    // 3d instructor review reminder.
    onboardingFollowUps,
    // Inventory sync from Stripe products to Convex (Convex HTTP endpoint)
    syncInstructorInventoryToConvex,
    // Clerk user linking - links guest purchases to Clerk user after signup
    linkClerkUserToSessionPacks,
    // Clerk instructor lifecycle - creates/deactivates instructor records based on Clerk role
    handleClerkUserCreated,
    handleClerkUserUpdated,
    // Clerk deletion lifecycle - idempotent receipt-first authorization revocation
    handleClerkUserDeleted,
    // Migration - one-time migration of existing guest session packs
    migrateGuestSessionPacks,
  ],
});