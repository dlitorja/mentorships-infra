# PostHog — error tracking and feature flags

Project: **mentorships-infra** (ID `801516`, organization Huckleberry Art Inc, US Cloud).
Host: `https://us.i.posthog.com`.

## Environment

Repository secret-free client configuration lives in Vercel environment variables:

- `NEXT_PUBLIC_POSTHOG_KEY` — the public project key (`phc_...`). Public client key by design; never use a PostHog personal API key here.
- `NEXT_PUBLIC_POSTHOG_HOST` — `https://us.i.posthog.com`.

Both must be set for the `mentorships-infra-platform` project in **Production** and the **staging** custom environment, then redeployed. `NEXT_PUBLIC_*` values are baked at build time.

## Error tracking

- **Client:** `apps/platform/instrumentation-client.ts` initializes `posthog-js` with `capture_exceptions: true`, pageview capture on, autocapture off, and `person_profiles: "identified_only"`.
- **Error boundaries:** `app/global-error.tsx` plus the admin, instructors, and instructor route error boundaries call `captureClientException` so errors caught by Next are still reported with stack traces.
- **Server:** `apps/platform/instrumentation.ts` implements Next's `onRequestError` and sends the error through `apps/platform/lib/posthog-server.ts` (`posthog-node`, flushed immediately for serverless).
- Axiom logging remains independent; PostHog does not replace `reportError`/`reportInfo`.

## Feature flag

Key: **`dashboard-instructor-list-hint`**

Surface: a small explanatory line under the dashboard's **Your Instructors** card. It is copy only and changes no access, billing, or fulfilment behavior. If the flag is absent/disabled or PostHog is not configured, the line does not render.

Create the flag in PostHog → Feature flags with key `dashboard-instructor-list-hint`. Enable it for a test user (or 100% for staging) to verify end to end. The key constant lives in `apps/platform/lib/posthog-flags.ts`.

## Verification

1. Deploy with both env vars set.
2. Open staging `/dashboard`; the extra line appears only when the flag is enabled for that user.
3. Trigger a synthetic client exception (browser console) or a server error on a non-production route; PostHog → **Error tracking** should show it with a stack trace.
4. If the Vercel env vars are missing, the SDK is a no-op and no flag/error events are sent.
