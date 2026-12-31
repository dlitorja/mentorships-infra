# Tech Queue #23 — Seminar MVP plan (first slice + roadmap)

**Status:** first slice implemented behind `SEMINAR_MVP_ENABLED` (exact `"true"` only; default off; staging-first; no production enablement).  
**Target:** Neil Gray January seminar, **100–300 attendees**.  
**Decision context:** Dee authorized deprioritizing support #55 and starting Seminar MVP #23 in parallel with NeetoCal.

## Existing reuse audit

- **Daily (`apps/platform/lib/daily.ts`)** — already provides private token-gated rooms, `createDailyRoom`, `resolveDailyRoom`, `createMeetingToken`, `patchDailyRoomProperties`, recording helpers, and webhook HMAC signing. Existing 1:1 rooms use `max_participants: 2`, `enable_knocking`, owner-only tokens, and never persist meeting tokens. Seminar first slice reuses the same config constants and token shape via `apps/platform/lib/seminar-daily.ts`; no live Daily calls are added.
- **Workspace (`convex/workspaces.ts`, `convex/adminWorkspaces.ts`)** — workspaces model 1:1/admin communication, not large public events. Seminars use separate additive tables and do not create a workspace per attendee. Future recording/post-offer can link a seminar to workspace/offer records when explicitly designed.
- **Auth (`apps/platform/lib/auth-helpers.ts`, `convex/adminWorkspaces.ts`)** — admin routes use `requireRoleForApi("admin")` plus Convex `isAdminUser` identity checks. Public signup is unauthenticated with minimal name/email; no Clerk account is created in the first slice. Daily participant roles must be resolved server-side, never from client input.
- **Email (`apps/platform/lib/email.ts`, `packages/emails`)** — existing Resend send/template infrastructure is reusable for confirmations/reminders in a later slice. First slice stores registration only; **sends no email** and makes no provider calls.
- **Recording (`convex/sessions.ts`, Daily webhook/B2 transfer/retention)** — existing pipeline is 1:1-session-oriented (session rows, Daily webhook, B2 transfer, consent). Seminars disable cloud recording in the first slice; recording is a later approved slice with consent/notice/retention design.
- **Feature flags** — follow exact-string fail-closed convention (`SEMINAR_MVP_ENABLED === "true"`). Admin/public Next pages and APIs return 404 when unset/false, and the Convex public/admin seminar functions also check the same deployment env flag so the off switch cannot be bypassed by direct Convex calls. Staging enablement requires the flag in both Vercel staging and Convex staging env; production remains unset/off.

## First slice delivered

### Data model (additive; `convex/schema.ts`)

- **`seminars`**: `slug` (unique index), `title`, optional `description`/`hostName`/`hostInstructorId`, `startAt`, optional `endAt`, optional `timezone`, `capacity` (1–300; target 100–300), `status` (`draft | published | canceled`), `createdBy`, `createdAt`, optional `updatedAt`. Indexes: `by_slug`, `by_status_startAt`, `by_startAt`.
- **`seminarRegistrations`**: `seminarId`, normalized `name`/`email`, `status` (`registered | canceled`), `createdAt`. Indexes: `by_seminar_email` (duplicate/idempotency check), `by_seminar_status` (capacity count), `by_email`.
- No existing table altered; no production Convex schema deployment as part of the feature PR.

### Backend (`convex/seminars.ts`, `convex/lib/seminarPolicy.ts`)

- `listSeminars` — admin-only; returns safe admin summaries + `registeredCount`/`remainingCapacity`.
- `createSeminar` — admin-only; validates/normalizes title/slug/capacity/start/end/text; unique slug; default `draft`.
- `getPublicSeminarBySlug` — published-only safe projection (no roster/emails/createdBy).
- `registerForSeminar` — validates/normalizes name/email/slug; checks published/not closed/duplicate/capacity and inserts atomically in the serializable mutation; returns only safe status/remaining count. Capacity is enforced server-side (1–300; Neil target 100–300).

### Admin + public HTTP/UI

- `GET/POST /api/admin/seminars` — feature-flag gated, admin-only; Zod validation; create/list.
- `GET /api/seminars/[slug]` and `POST /api/seminars/[slug]/register` — feature-flag gated public endpoints; minimal validation; no PII logged; safe status responses (201 registered, 409 duplicate/full/closed/not open, 404 not found/flag off).
- `/admin/seminars` — admin list + create form (flagged; protected by existing admin middleware/role gate).
- `/seminars/[slug]` — public details + signup form with capacity remaining (flagged; 404 when off/not found/full shows no waitlist yet).

### Daily permission design (`apps/platform/lib/seminar-daily.ts`)

| Role | Daily token | Room management / admit / mute | Screen share | Cloud recording |
| --- | --- | --- | --- | --- |
| `host` | `is_owner: true` | yes | yes | **no** (refused in first slice) |
| `moderator` | `is_owner: true` | yes | yes | **no** (refused) |
| `attendee` | `is_owner: false` | no | yes | **no** (refused) |

- Daily currently exposes a binary owner/participant token model; host/moderator map to owner only while seminar recording is disabled and `startCloudRecording` is refused for all roles. Role resolution is server-side only (`resolveSeminarParticipantRole` takes trusted facts, never request role). No meeting tokens persisted. Room property builder uses private room, `enable_knocking`, max participants clamped 2–300, `enable_recording: false`, 24h expiry/eject and 4h cap. No live Daily room/token calls in first slice.

## Tests

- `convex/seminars.test.ts` — admin auth create/list, public safe projection, signup capacity/duplicate/not-open/closed/invalid, PII/roster safety.
- `apps/platform/lib/seminar-feature.test.ts` — exact-`"true"` gating/default off.
- `apps/platform/lib/seminar-daily.test.ts` — host/moderator/attendee capability matrix, owner flags, recording refusal, room properties/capacity clamp, room name validation.
- `apps/platform/app/api/admin/seminars/route.test.ts` — flag/off 404, admin auth mapping, create/list validation.
- `apps/platform/app/api/seminars/[slug]/route.test.ts` and `register/route.test.ts` — flag/off 404, validation, success/full/duplicate/closed responses, no PII leakage.

## Roadmap (not in first slice)

1. **Waitlist:** table/status for full or closed seminars; notification when seats open; no duplicate signup; operator controls; privacy retention period.
2. **Recording:** explicit host/attendee consent notice; only after approved flag, enable Daily cloud recording on seminar rooms, reuse B2 transfer/retention pipeline with seminar metadata and retention bounds; privacy/legal review before enablement.
3. **Reminders/email:** reuse Resend templates for confirmation, 24h/1h reminders, timezone/DST handling, cancellation/reschedule notices, idempotent sends and bounce/suppression handling; no sends until approved staging window.
4. **Post-offer:** after seminar, approved follow-up offer/checkout (Kajabi/Stripe) or mentorship waitlist conversion; no payment/offer implementation in first slice.
5. **Scale/ops for Neil January (100–300):** verify Daily plan concurrency/participant limits for 300, staging load test, rate limiting/Turnstile on public signup before production, admin roster export/cancel, observability/alerts, feature-flag rollout runbook, rollback.
6. **Security/privacy:** public signup rate limiting/abuse protection, optional verified-email step, retention/purge policy for registrant PII, audit log, admin role checks, no token/PII logs.

## Blockers / decisions

- Staging enablement needs `SEMINAR_MVP_ENABLED=true` in **Vercel staging** and **Convex staging** environments only (never production); schema/functions deploy via normal staging deploy; no production enablement approved. With either flag unset/false, seminars are hidden and Convex public functions fail closed.
- Public signup has existing proxy `forms` rate-limit policy, but no dedicated per-seminar/CAPTCHA/email-verification control in first slice (must be added before production use).
- No email confirmation/reminders, waitlist, recording, or post-offer in first slice.
- Daily max-participant plan limit for 300 must be confirmed by operator before live event.
- No payment/pricing fields yet; post-offer/checkout is a later approved slice.
