import { defineApp } from "convex/server";
import { v } from "convex/values";
import migrations from "@convex-dev/migrations/convex.config.js";
import rateLimiter from "@convex-dev/rate-limiter/convex.config.js";

const convex = defineApp({
  env: {
    EMAIL_FROM_TRANSACTIONAL: v.optional(v.string()),
    EMAIL_FROM_MARKETING: v.optional(v.string()),
    EMAIL_FROM_STAGING: v.optional(v.string()),
    RESEND_WEBHOOK_SECRET: v.optional(v.string()),
    RESEND_API_KEY: v.optional(v.string()),
    TURNSTILE_SECRET_KEY: v.optional(v.string()),
    TURNSTILE_ALLOWED_HOSTNAMES: v.optional(v.string()),
    // PR workspace-storage-1 (widen): name of the Backblaze B2
    // bucket that workspace uploads (images, chat files, note
    // attachments) flow into. Kept distinct from `B2_BUCKET_NAME`
    // (the instructor-uploads bucket) so workspace retention cannot
    // accidentally delete instructor-uploaded recordings.
    WORKSPACE_STORAGE_BUCKET_NAME: v.optional(v.string()),
    // HUC-95: Inngest public-ingest event key, used by
    // `convex/onboardingQuestionnaireActions.ts:notifyInstructorOnSubmission`
    // to POST `questionnaire/submitted` events to `inn.gs`.
    // The same key is also configured in
    // `apps/platform/inngest/client.ts` for the Next.js-side
    // SDK calls. We declare it here for type-safe reads via
    // the generated `env` export from `_generated/server`; in
    // dev/tests that export aliases `process.env`, so
    // `convex-test` harnesses can keep mocking env vars by
    // setting `process.env.INNGEST_EVENT_KEY`. The deploy
    // script syncs the value here AND in the Next.js
    // `.env*` files; a missing value is treated as "skip the
    // send" rather than a hard fail so a misconfigured env
    // doesn't break the questionnaire-submit path.
    INNGEST_EVENT_KEY: v.optional(v.string()),
    // Tech Queue #74 staging-only Convex rate-limiter pilot. Default off:
    // production throttling requires an explicit exact-"true" deployment
    // enablement; false/unset/any other value skips limiter enforcement.
    RATE_LIMIT_PILOT_ENABLED: v.optional(v.string()),
  },
});
convex.use(migrations);
convex.use(rateLimiter);

export default convex;
