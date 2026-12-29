# NeetoCal P1 dry-run and P0 readiness prep

Prep-only reference for the NeetoCal B2 integration. Nothing in this slice
calls the NeetoCal API, writes to the vendor, creates sessions, or enables the
feature. All new behavior is behind the existing off-by-default phase gates
(`NEETOCAL_ENABLED`, `NEETOCAL_SYNC_ENABLED`, and the PostHog sync flag).

## Current state (2026-12-17)

- **P0 status — operator/coordinator context:** **7/10 PASS** — T3 and T5–T10
  passed; **T1, T2, T4 are blocked** on a throwaway instructor identity plus
  Google/iCloud test calendars.
- **Documentation gap:** the on-disk evaluation Progress Log
  (`docs/plans/2026-12-07-neetocal-booking-evaluation.md` §7) has **not** been
  updated with the T1–T10 results. The only committed P0 artifact is the
  captured webhook wrapper shape in
  `apps/platform/app/api/webhooks/neetocal/route.test.ts` (including a
  `Correlation ID` detail entry). Record the T1–T10 evidence in §7 before any
  live provisioning writes.
- **iCloud/Apple is parked:** there is no signed-in Apple device and the Apple
  reset returned 503 on 2026-12-17. One retry is scheduled for 2026-12-19. Do
  not attempt Apple recovery, an account reset, or an iCloud connection.
- **P1 scaffold** is merged on `staging`: config/flags/client/signature/
  mappers/projection/provisioning, webhook + health routes, admin webhook
  ledger, Convex ledger/quarantine, and the HUC-209 smoke script.
- **Production** is disabled and has no `NEETOCAL_*` env vars.
  `/api/health/neetocal` returns `status: "disabled"`.
- **Staging workspace** `huckleberry-art.neetocal.com` is test/staging only.
  Canonical staging host is `https://staging.mentorships.huckleberry.art`
  (webhook `/api/webhooks/neetocal`, health `/api/health/neetocal`).
  `dev.mentorships.huckleberry.art` is a permanent 301 to production and must
  never be used for webhooks or health checks.

## What the dry-run slice computes

- `apps/platform/lib/neetocal/reconcile.ts` — pure field-level diff between
  the deterministic provisioning plan (`provisioning.ts`) and a normalized
  fixture snapshot, plus a deterministic dry-run reconcile report with totals
  (`in_sync`, `drift`, `needs_provisioning`, `blocked`). The execution helper
  requires both the sync phase flag and `NEETOCAL_SYNC_ENABLED`, returns
  `status: "dry_run"`, `executed: false`, `vendorWrites: []`, and never calls
  `neetoFetch` or `fetch`.
- The snapshot type is a **normalized fixture contract**
  (`ProvisioningSnapshot`), not a claim about raw vendor response bodies. A
  later adapter must map confirmed vendor responses into this shape.
- `apps/platform/lib/neetocal/status.ts` +
  `apps/platform/components/neetocal/neetocal-sync-status-card.tsx` — pure
  status-card view model and reusable card. It only receives presence booleans
  and sanitized sync metadata; it never receives API keys, webhook secrets, or
  raw config values. Instructor-role cards hide vendor ids.
- `convex/neetocal.ts` `listInstructorSyncStatusForAdmin` — admin-only,
  bounded, read-only sanitized read of instructor NeetoCal projection fields
  (excludes Google refresh tokens and returns only a boolean for working
  hours). Rendered on `/admin/neetocal` alongside the existing webhook ledger;
  the instructor card is rendered on `/instructor/availability`.

### Fixture-only verification

```bash
pnpm test:unit --run \
  apps/platform/lib/neetocal \
  apps/platform/components/neetocal \
  apps/platform/app/api/webhooks/neetocal \
  apps/platform/app/api/health/neetocal
pnpm test:convex --run convex/neetocal.test.ts convex/neetocal.admin.test.ts
NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter @mentorships/platform typecheck
pnpm exec tsc -p convex/tsconfig.json --noEmit
```

All tests are deterministic and make no network or vendor calls and write no
sessions.

## Vendor-contract status

Verified in code/docs (fixtures/tests) vs still requiring vendor confirmation:

| Area | Verified in repo | Still needs vendor confirmation |
| --- | --- | --- |
| Webhook signing | `x-neeto-webhook-signature: sha256=<hex>`, HMAC-SHA256 over raw body, timing-safe reject missing/malformed; 256 KB byte cap; ignored while disabled; 503 missing secret; 500 on ledger failure so vendor retries (`signature.ts`, `route.ts`, route tests) | Whether the same secret/header covers all event types; rotation/multiple secrets; whether a provider event id exists outside the captured wrapper; replay semantics |
| Webhook payload | Captured fixture in `route.test.ts`: `{ webhook: { source: "neetoCal", method: "create" \| "update" \| "cancel", id: <shared booking UUID>, sid, details: [{ field: "Correlation ID", field_code: "correlation_id", value }] } }`. Classifier maps `method` → type and `sid` → bookingSid; wrapper has no provider event id so dedupe uses raw-body hash | Exact event names for confirmed/rescheduled/cancelled/no-show/meeting-ended/outcome-changed/payment/refund; whether a writable correlation id round-trips on every event; student/time/slot field names |
| Provisioning endpoints | Plan/builders assume `POST /team-members` body `{ emails: [email] }` and a meeting-from-template body `{ template_id, hosts, slug, name }` (`provisioning.ts`, tests). Docs disagree: briefing says `POST /scheduling-links`, integration plan §13.1 says `POST /meetings` | Exact path and field names for team member + link create/update; response fields (ids/sids/status); invite/resend behavior; template/availability response shapes |
| Booking fields/errors | Contract only (plan §2.2): `POST /bookings` without `override_availability`; 201 stores SID; 409/422 slot conflict; 5xx keeps session `failed` and retries; `PATCH /bookings/{sid}` reschedule/cancel; client retries GET only on 429/5xx and never replays writes (`client.ts`, test) | Actual success/error response bodies; SID field name; `metadata`/`form_responses` round-trip; override/`already_overridden` echo; cancel status value |
| Buffers / stale reads | Mappers send only `after_buffer_time` for `bufferMinutesBetweenSessions`, `lead_time` (minutes assumed) with `is_lead_time_in_business_days: false`, and advance as `number_of_days_into_the_future` (`mappers.ts`, tests). No slots cache/rate-limit code exists yet | Vendor semantics of before/after buffer (does single after-buffer avoid doubling?); lead-time units; whether PATCH affects existing bookings immediately; slots cache/stale-read behavior; T2 sync lag (Google ≤ 30 min, iCloud ≤ 10 min per eval §6.2 Q8) |
| Calendar response | Authoritative `GET /calendar-connections` returns per-provider `connected` / `needs_reconnecting` / `not_connected` (see 2026-12-22 update below); `status.ts` uses it first and falls back to interim `available_calendars` (empty = not connected) only when no authoritative row matches; no Google tokens stored by Huckleberry | Multi-calendar edge cases beyond documented provider statuses; live staging verification only after separate approval; no production behavior change |
| Timezone | Mappers pass `time_zone` through unchanged (IANA string), convert `HH:MM` → 12-hour vendor times, expand date-only blocked ranges in UTC; P0 T9 reported PASS by coordinator but not in repo docs | Vendor acceptance of IANA zones (DST + half-hour zones), date-override interpretation timezone, DST-day lead/buffer behavior; add measured T9 evidence to §7 |

### Vendor answers recorded 2026-12-21 (Sagar Anadkat)

These answers are authoritative for the P1/N3 design; no live vendor provisioning or
API calls are implied by recording them here.

- **Cutoff/template fields:** `cancellation_lead_time` and `rescheduling_lead_time`
  exist in the NeetoCal app/template now; API write support was confirmed available on
  **2026-12-22** via `PATCH /meetings/{meeting_sid}` and
  `PATCH /meeting-templates/{id}` (see Dec 22 update below). `template_id` propagates
  template settings. After cutoff the student cannot cancel/reschedule in the NeetoCal
  UI, but the **NeetoCal API bypasses cutoff** — Huckleberry must keep enforcing the 12h
  cutoff before every cancel/reschedule API call. Adopted value:
  720 minutes for both fields (`getNeetoCalTemplateCutoffConfig` in `config.ts` /
  `buildNeetoCalTemplateCutoffConfig` and `buildNeetoCalCutoffPayload` in
  `session-change-cutoff.ts`).
- **Vendor emails/invites (accepted 2026-12-22):** Disable NeetoCal confirmation,
  rescheduled, and cancelled emails; Huckleberry/Resend remains the authoritative booking
  confirmation owner and its confirmation email **must contain the join link**. The
  **Google Calendar student invite cannot be disabled** by the vendor; it is unavoidable
  and **remains only as the calendar hold — not an authoritative confirmation**. Students
  and instructors rely on the Huckleberry confirmation for the join link and must not
  treat the Google Calendar invite as authoritative. Policy metadata lives in
  `apps/platform/lib/neetocal/email-suppression.ts`; no vendor API/email behavior changes
  or sends are implied. Do not describe the Google invite as disableable.
- **Google OAuth/calendar connection:** Google OAuth is hosted by NeetoCal, which never
  returns or stores Google tokens to Huckleberry. A broken calendar connection emails
  the instructor. Authoritative per-provider status comes from
  `GET /calendar-connections` (see Dec 22 update below); the interim
  `available_calendars` empty = **not connected** signal is used only when no
  authoritative row is available. Calendar preferences are `override_calendars` /
  `event_add_calendar_ids` and `override_conflict_check_calendars` /
  `conflict_check_calendar_ids`; busy statuses are `busy` / `oof`.
- **Webhooks:** Retries span roughly 5 hours, deliveries are unordered, and there is no
  event ID; fetch the booking's latest state and dedupe the same raw body.
- **Provisioning:** No idempotency keys — use a deterministic slug and check existing
  instructor/availability before retrying. Provisioning defaults: duration 60,
  `after_buffer_time` 15, `lead_time` 1440,
  `schedulable_range_type: "number_of_days_into_the_future"`,
  `number_of_schedulable_days_into_the_future` 30, and set the template. No production
  provisioning/rollout without Dee approval.

### Vendor API update recorded 2026-12-22 (apidocs.neetocal.com)

- **Cutoff API support now available; 720 adopted, Huckleberry gate retained.**
  `PATCH /meetings/{meeting_sid}` and `PATCH /meeting-templates/{id}` accept
  `cancellation_lead_time` and `rescheduling_lead_time` (integer minutes, min 0). Links
  and templates send **720** for both; `template_id` propagates. Vendor docs: cutoff
  "doesn't apply to cancellations made through the API, which count as the host's", so
  Huckleberry's 12h pre-API gate (`assertSessionChangeAllowedForNeetoCalApi` + Convex/API
  cutoff enforcement) remains mandatory before vendor cancel/reschedule calls.
- **Authoritative List calendar connections status.** `GET /calendar-connections` under
  `https://{subdomain}.neetocal.com/api/external/v2` with `X-Api-Key`. Optional query:
  `emails[]` (at most 50, pass once per email), `page_number` (1-based, default 1),
  `page_size` (default 30). Response:
  `{ calendar_connections: [{ name, email, google_calendar, outlook, icloud }],
  pagination: { total_records, total_pages, current_page_number, page_size } }`.
  Each provider is `connected | needs_reconnecting | not_connected`; `needs_reconnecting`
  means reconnect is needed (shown even if another same-type account works);
  `not_connected` means never connected/ disconnected/ dismissed broken-connection notice.
  Workspace API key lists whole workspace; includes people who do not host a link yet.
  `status.ts`/status surfaces use matching rows as authoritative per provider, surface
  `needs_reconnecting` as a warning, and fall back to interim `available_calendars` only
  when no authoritative row is available. No Google tokens are stored by Huckleberry;
  NeetoCal hosts OAuth and emails the instructor on broken connections. Accepted
  2026-12-22 duplicate Google Calendar invite policy wording above is unchanged.

## Google-side readiness checklist (throwaway instructor identity/calendar)

Executable by Dee/admin in the staging NeetoCal workspace only — no accounts
created from this repo, no credentials pasted into chat/trackers/logs, and no
changes to production env, DNS, Vercel, or webhooks.

1. **Confirm workspace and avoid production.**
   - Open `huckleberry-art.neetocal.com` (test/staging only) and not any clean
     production workspace.
   - Use `https://staging.mentorships.huckleberry.art/api/webhooks/neetocal`
     if a webhook is configured; never configure `dev.` or a `*.vercel.app`
     preview host.
2. **Create/confirm the throwaway instructor identity.**
   - Use a throwaway email/account controlled by Dee/admin (never a real
     instructor's inbox, never a reused personal account).
   - Confirm an explicit email is on file; the platform requires one and
     refuses to invent it (`provisioning.ts`).
   - Keep platform staging identity separate from personal Clerk/Google
     accounts; do not use Clerk SSO into NeetoCal.
3. **Prepare the throwaway Google account + test calendar.**
   - Use a dedicated Google account, not a personal or production mailbox.
   - Create a separate calendar owned by the throwaway account (e.g.
     `NeetoCal P0 Test`) and use the account owner; optionally share it with a
     second test account for ACL checks.
   - Set the calendar/account timezone to a DST-observing zone (e.g.
     `America/Chicago`) and also verify a half-hour zone (e.g. `Asia/Kolkata`).
   - Check timed events, an all-day event, a recurring event, and a
     DST-boundary date event render at the expected wall-clock time.
4. **Connect Google inside NeetoCal (staging workspace).**
   - In the staging NeetoCal workspace, connect the throwaway Google account
     via NeetoCal's calendar connection/calendar preferences; grant only the
     requested calendar permissions.
   - Select the throwaway test calendar for busy-time conflict checking and
     confirm NeetoCal shows Google as connected.
   - Do not connect a production instructor calendar.
5. **Run the P0 timing/blocking checks.**
   - T1: with the scheduling link from the template, add a busy event on the
     test calendar inside working hours; verify `GET /meetings/{sid}/slots`
     reflects it (slot blocked). Repeat for a second provider after iCloud is
     unparked; do not attempt iCloud before the single Dec 19 retry.
   - T2 (Google only for now): record exact time from adding an event to slot
     disappearing (must be ≤ 30 min) and from removing it to slot returning
     (must be ≤ 30 min). Repeat on a second weekday and record minutes in the
     evaluation doc §7.
   - T4: inspect the instructor and student invite body; confirm it can carry
     a platform URL (or vendor invites can be disabled cleanly) and contains
     no vendor video link.
   - T5: confirm client emails/reminders are disabled on the test link, book a
     test slot to a throwaway mailbox, wait, and confirm zero vendor client
     emails; keep platform emails as the primary channel.
   - Recheck T6 (Daily.co off, no vendor room), T7 (pushed hours + blocked
     range + buffer + lead + advance match slots), T8 (`override_availability`
     / `already_overridden` behavior), T9 (DST + half-hour timezone round-trip
     vs `apps/platform/lib/timezone.ts`), and T10 (slots from pushed
     availability with no calendar connected).
6. **Cleanup and evidence.**
   - Record raw captured webhook payloads only in private/internal artifacts
     (never commit student PII or secrets); summarize field names and
     correlation-id results in §7.
   - Remove test bookings/events from the throwaway calendar and NeetoCal test
     workspace as appropriate; do not delete production data or real
     instructor links.

## Apple/iCloud parking rule

Do not attempt Apple Account recovery, account reset, or iCloud connection.
One retry is scheduled for 2026-12-19; until then T1/T2 iCloud legs stay
blocked. Google-side readiness above can proceed independently.
