---
name: NeetoCal Platform Integration — Implementation Plan (B2)
overview: Integrates NeetoCal into apps/platform under the recorded B2 decision — Convex stays authoritative for availability, booking, packs, workspaces, completion/accounting, and booking email; NeetoCal is the external-calendar and availability projection. Replaces our Google OAuth/credential custody with NeetoCal calendar sync. Includes file-by-file disposition, staging-first PR phases, per-role UX, HUC-194 remainder, risks, and the account-access blocker.
status: aligned to the recorded 2026-12-07 B2 decision. No booking code changes until the P0 spike passes and the freeze is lifted for the listed files.
primary_app: apps/platform
baseline: staging @ b3bb292 (2026-12-14); main @ d8a5b8d
todos:
  - id: restore-b2
    owner: user
    phase: 0
    content: Confirm B2 remains the recorded decision (operator confirmed 2026-12-14)
    status: done
  - id: vendor-spike
    owner: agent
    phase: 0
    content: On account access, run T1–T10 — capture webhook payloads, correlation id, invite body, email suppression, sync lag
    status: pending
  - id: lift-freeze
    owner: user
    phase: 0
    content: Lift the booking-code freeze for the P1/P2 file list after the spike passes
    status: pending
---

# NeetoCal Platform Integration — Implementation Plan (B2)

**Status:** aligned to the recorded **B2** decision (2026-12-07). This document does not
change code. The booking surface stays frozen until the P0 spike passes and the operator
lifts the freeze for the files listed in §3.

**Baseline:** `staging` at `b3bb292` (2026-12-14), `main` at `d8a5b8d`.
**Decision record:** `docs/plans/2026-12-07-neetocal-booking-evaluation.md` §6.2 and §7.
**Orientation:** `docs/plans/neetocal-briefing.md`.

### Correction log

- **2026-12-14:** An earlier draft of this plan proposed vendor-first booking (NeetoCal
  creates the booking; Convex learns by webhook). The operator rejected that direction and
  confirmed **B2 stands**: Convex remains authoritative for availability and booking;
  NeetoCal is the projection. This revision restores B2 throughout. No code was changed by
  either draft.
- **2026-12-21:** Vendor answers from Sagar Anadkat (NeetoCal) updated Google OAuth/connection
  status, calendar-preferences field names and busy statuses, provisioning defaults/template
  and retry behavior, webhook retry/ordering/event-id behavior, and vendor email/calendar-invite
  policy. See **§1.2 Vendor answers (2026-12-21)** and the inline updates in §2, §5–§7, §9,
  §11, and §13.
- **2026-12-22:** Dee accepted the duplicate Google Calendar student invite decision (policy
  wording/metadata/tests/docs only; no vendor API/email changes or sends): the Google invite
  is unavoidable and remains only as the calendar hold, **not authoritative**; NeetoCal
  confirmation/rescheduled/cancelled emails stay disabled; Huckleberry/Resend booking
  confirmation is authoritative and must contain the join link; students/instructors rely on
  the Huckleberry confirmation for the join link and must not treat the Google Calendar
  invite as authoritative. PR #1340 merged to staging (`ca92c6a4`) and PR #1341 updated by
  normal merge.

### 1.2 Vendor answers (Sagar Anadkat, 2026-12-21) — authoritative updates

Labels below distinguish **implemented/tested** in PR #1341 (staging-only) from
**design-only/future** and **accepted decisions**. No production provisioning,
live vendor calls, token storage, or rollout was performed.

1. **Google OAuth / connection status — implemented/tested status logic; authoritative
   List calendar connections endpoint added 2026-12-22 (§1.3); design no token custody.**
   Google OAuth is hosted by NeetoCal; NeetoCal never returns or stores Google tokens in
   Huckleberry. A broken calendar connection emails the instructor. NeetoCal
   `GET /calendar-connections` (List calendar connections) is authoritative for per-provider
   `connected` / `needs_reconnecting` / `not_connected` status; `status.ts` resolves it
   (`resolveNeetoCalCalendarConnection`), surfaces `needs_reconnecting` warnings and card
   copy. The interim `available_calendars` signal (**empty list = not connected**, never
   infer connected from empty) remains a fallback only when no authoritative List calendar
   connections row matches; optional `instructors.neetoAvailableCalendarCount` stores only
   the count (0 = not connected), never tokens/calendar ids. Huckleberry must not
   read/store Google tokens; reconnect happens in NeetoCal.
2. **Calendar preferences / busy statuses — implemented/tested pure helpers; future adapter.**
   Exact vendor fields: `override_calendars`, `event_add_calendar_ids`,
   `override_conflict_check_calendars`, `conflict_check_calendar_ids`. Busy statuses are
   exactly `busy` and `oof`. `calendarPreferences.ts` maps/parses only these names and
   vocabulary; no alternate field names/status values are invented. Live adapter wiring
   remains future/design-only.
3. **Provisioning fields/defaults/template — implemented/tested defaults; cutoff API
   support added 2026-12-22 (§1.3).** Defaults: `duration` `60`, `after_buffer_time` `15`,
   `lead_time` `1440`, `schedulable_range_type` `number_of_days_into_the_future`,
   `number_of_schedulable_days_into_the_future` `30`. Apply the same values to the meeting
   template too (`NEETOCAL_TEMPLATE_DEFAULTS` in the provisioning plan); `template_id`
   propagates. Convex per-instructor settings override valid values; unset/invalid fields
   fall back to these defaults. `cancellation_lead_time` / `rescheduling_lead_time` (integer
   minutes, min 0) are now writable through `PATCH /meetings/{meeting_sid}` and
   `PATCH /meeting-templates/{id}`; Huckleberry adopts **720 minutes** for both in link and
   template payloads. NeetoCal UI enforces the cutoff for students, but API cancellations
   still bypass it, so Huckleberry must keep enforcing the 12-hour cutoff **before** any API
   cancel/reschedule call (cutoff/email implementation merged via PR #1340 to staging
   `ca92c6a4`; PR #1341 keeps the provisioning defaults/template/cutoff-config integration
   coherent on merge).
4. **Provisioning retries / no idempotency keys — implemented/tested pure helper; no live
   provisioning.** NeetoCal provisioning has no idempotency keys. Use a deterministic,
   URL-safe slug derived from the explicit slug or instructor email
   (`buildDeterministicInstructorSlug`) and check existing team member / meeting slug /
   availability records before retrying (`buildProvisioningRetryPlan` → `exists_noop` vs
   `create`) to avoid duplicates. `executeInstructorProvisioningScaffold` remains dry-run
   only; no vendor POST/PATCH calls.
5. **Webhooks: retries ~5h, unordered, no event ID — implemented/tested canonical dedupe;
   latest-state fetch design-only/future.** NeetoCal retries deliveries for ~5 hours,
   delivery is unordered, and payloads have **no event ID** (the shared booking UUID is
   never a provider event id). Ledger keeps exact raw-body SHA-256 dedupe and adds optional
   canonical `payloadFingerprint` (stable JSON key order/whitespace) with index
   `by_payloadFingerprint`, so a retry with reordered JSON keys is a no-op rather than a new
   event; identical-body replay remains no-op. Because there is no vendor event id, a
   later legitimate state that repeats an earlier canonical payload is also a no-op; the
   latest booking state fetch below is authoritative for current truth. **Do not trust
   webhook event ordering or payload age**: the webhook is a trigger/correlation hint; before applying booking state,
   P4 reconciliation must fetch the latest vendor booking state (`GET /bookings/{sid}`) and
   apply idempotently against the existing Convex session. Current N2 guardrail remains
   ledger-only (no session/booking writes); raw payload 30-day retention/purge unchanged.
6. **Vendor emails / duplicate Google Calendar invite — ACCEPTED 2026-12-22 (Dee);
   wording/policy metadata/tests/docs only; no vendor API/email behavior changes or sends.**
   Disable NeetoCal confirmation, rescheduled, and cancelled emails; Huckleberry/Resend is
   the authoritative booking confirmation owner and its confirmation email **must contain
   the join link**. Exact vendor API field names for those three email toggles were not
   provided; configure/verify in the NeetoCal app/template and do not invent undocumented
   API fields (Step 77 already observed `is_email_reminders_enabled` does not reliably
   PATCH). The Google Calendar **student invite cannot be disabled by NeetoCal**; it is
   unavoidable and **remains only as the calendar hold**. It is **not** an authoritative
   confirmation. Students and instructors rely on the Huckleberry/Resend confirmation for
   the join link and must not treat the Google Calendar invite as authoritative. The
   accepted policy metadata lives in `apps/platform/lib/neetocal/email-suppression.ts` and
   its tests; cutoffs/email suppression are implemented in merged PR #1340.
7. **Production stance.** No production provisioning/rollout without explicit Dee approval;
   PR #1341 remains staging-only, open, and unmerged. No credentials/secrets/tokens retrieved
   or stored; no live vendor/Convex/staging data calls or writes.

### 1.3 Vendor API update (2026-12-22, apidocs.neetocal.com) — authoritative

Supersedes the earlier "API later" / "connection endpoint unavailable" wording while
preserving all vendor facts and the accepted 2026-12-22 duplicate-Google-invite policy:

1. **Cutoff API fields now supported; adopt 720 minutes, keep Huckleberry gate.**
   `cancellation_lead_time` and `rescheduling_lead_time` (integer minutes, min 0) are
   accepted in `PATCH /meetings/{meeting_sid}` (Update scheduling link) and
   `PATCH /meeting-templates/{id}` (Update scheduling link template). `template_id`
   propagates template settings. We send **720** for both in link-settings and template
   PATCH payloads (`buildNeetoCalCutoffPayload`, `NEETOCAL_LINK_SETTING_DEFAULTS`,
   `NEETOCAL_TEMPLATE_DEFAULTS`, `buildNeetoCalTemplateCutoffConfig`). Vendor docs state
   cutoff "doesn't apply to cancellations made through the API, which count as the host's";
   therefore the Huckleberry 12h pre-API guard (`assertSessionChangeAllowedForNeetoCalApi`
   plus Convex mutation/API gates) remains mandatory before every vendor cancel/reschedule
   call. No schema change.
2. **List calendar connections is authoritative status.**
   `GET /calendar-connections` under `https://{subdomain}.neetocal.com/api/external/v2`
   with `X-Api-Key`. Optional query: `emails[]` (only those team members, at most 50,
   repeated once per email), `page_number` (1-based, default 1), `page_size` (default 30).
   Response:
   `{ calendar_connections: [{ name, email, google_calendar, outlook, icloud }],
   pagination: { total_records, total_pages, current_page_number, page_size } }`.
   Per-provider values are exactly `connected | needs_reconnecting | not_connected`;
   `needs_reconnecting` means a connection stopped working and the member must reconnect
   (shown even when another same-type account works); `not_connected` means never
   connected, disconnected, or dismissed broken-connection notice. Workspace API key sees
   the whole workspace (signed-in non-manage user sees self); the list includes people who
   do not host a scheduling link yet. `status.ts` treats matching `calendar_connections`
   rows as authoritative per provider, surfaces `needs_reconnecting` as a warning/status,
   and falls back to interim `available_calendars` empty = not_connected only when no
   authoritative row is available. Huckleberry stores no Google tokens; NeetoCal hosts
   OAuth and emails the instructor when a connection breaks.

### Implementation status (2026-12-14)

- **PR A — HUC-194:** implemented on `feat/huc-194-pack-dates-admin-edit`. Shared
  date-only formatter, `N of M` student views, admin pack editor with required reason,
  optimistic concurrency, and audit. Follow-up review fixes: date-only edits preserve
  expired/depleted status, admin gate reuses `isAdminUser` (userId + clerkId), `expiresAt`
  participates in concurrency, and Convex error codes map to 409/400/422. Checks: 9 Convex
  mutation tests, 6 route tests, 8 formatter tests, platform typecheck, platform lint
  (0 errors; pre-existing warnings only).
- **PR B — P1 scaffold:** implemented on `feat/neetocal-p1-scaffold`. Server-side phase
  gates (PostHog flag + `NEETOCAL_ENABLED` / `NEETOCAL_WEBHOOK_ENABLED`), HMAC verifier,
  ledger + quarantine table, webhook route (records only; **no session writes**), health
  route, schema widen, and env placeholders. Follow-up review fixes: no retry on vendor
  writes, UTF-8 byte body limit, trimmed unauthenticated health output, and 30-day raw
  payload purge. Checks: 15 app tests, 5 Convex ledger tests, full Convex suite (1,285
  tests), platform typecheck, platform lint (0 errors; pre-existing warnings only).
- **PR C — P1 ops + HUC-209 tooling:** stacked on PR B. Admin `/admin/neetocal` ledger
  (sanitized, filterable) with admin-only requeue for quarantined/failed deliveries, and
  `scripts/neetocal-webhook-smoke.mjs` + runbook for the HUC-209 staging checks. No vendor
  calls and no session writes. Checks: 5 Convex admin tests, platform typecheck, platform
  lint (0 errors; pre-existing warnings only).
- **PR #1341 — N2-A quarantine/mapping guardrails + 2026-12-21 vendor answers + 2026-12-22
  accepted duplicate-invite policy:** open staging-only PR (base `staging`, unmerged;
  updated by normal merge with `origin/staging` including PR #1340 `ca92c6a4`). Adds
  deterministic quarantine/mapping guardrails, admin manual map existing-session-only +
  audit, canonical webhook `payloadFingerprint` dedupe, calendar connection status from
  `available_calendars`, calendar-preferences/busy helpers, provisioning
  defaults/template defaults/deterministic slug + retry duplicate-check (coexisting with
  #1340 cutoff/email suppression), vendor-answer design updates (§1.2), and the accepted
  duplicate Google Calendar invite decision metadata/wording/tests (§1.2 #6). No live
  vendor provisioning/webhook calls/emails or production rollout.

---

## 1. The decision we are implementing

**B2 — integrate, not replace.**

| Concern | Authority | Projection / consumer |
| --- | --- | --- |
| Instructor identity, role, email | **Convex** | NeetoCal team member |
| Hours, buffers, lead time, advance window, blocked dates | **Convex** | NeetoCal availability + link settings |
| Personal calendar busy time | Instructor's provider | **NeetoCal reads it** |
| Offered slots | Convex rules ∩ NeetoCal busy time | UI reads the intersection |
| Booking creation | **Convex** (`sessions.createSession`) | NeetoCal `POST /bookings` |
| Booking time + status | **Convex** | NeetoCal booking |
| Pack balance, seat, refund/grace/rollover | **Convex only** | never delegated |
| Workspace membership / archive | **Convex only** | never delegated |
| Session completion / accounting | **Convex** | vendor events may inform, never decide |
| Changes made in NeetoCal UI | NeetoCal | Convex, via signed webhook, **mapped only** |
| Daily room, recordings, consent, notes | **Convex** | never delegated |
| Booking confirmation/reschedule/cancel email | **Convex / Resend** | vendor client email suppressed |
| Calendar invite / external event | — | **NeetoCal** |

Two rules keep this honest:

1. **A NeetoCal booking is a projection of a Convex session. NeetoCal never creates a
   session.**
2. **An unmapped vendor booking is quarantined, not imported.**

### 1.1 What this means for the original brief

The original request described several vendor-first behaviors. Under B2 they are adjusted:

| Brief item | B2 disposition |
| --- | --- |
| Replace `components/calendar/*` with NeetoCal embed/link | **Keep our booking UI.** It reads NeetoCal-backed availability, but Convex creates the session. An embed may be used later as a slot-picker only if it does not own booking. |
| Replace instructor availability / scheduling settings with NeetoCal links/limits/buffers | **Keep our forms authoritative.** Push values to NeetoCal; show sync status. NeetoCal's editor is the B1 escape hatch, not the default. |
| Replace Google OAuth with NeetoCal calendar sync | **Yes.** Retire our OAuth/credential custody; instructors connect calendars in NeetoCal. |
| Drop/replace checkout availability preview | **Keep the preview**, but source it from NeetoCal busy time ∩ Convex rules (cached). |
| `app/api/bookings/*` becomes webhook receiver + accounting | **No.** Booking routes stay Convex-first; the webhook receiver is a separate route and is reconciliation-only. |
| Sessions fed by webhooks | Sessions are **created by Convex**; webhooks map changes made in NeetoCal UI onto existing sessions and reconcile drift. |
| Booking emails from NeetoCal | **Ours remain primary.** Suppress vendor client emails/reminders; the vendor's calendar invite is the external calendar projection. |

If the operator later wants the vendor booking page, that is a new decision (B1 or A), not a
silent drift from B2.

---

## 2. Target flows

### 2.1 Read slots

1. Caller eligibility: Convex (pack active, remaining > 0, workspace active).
2. Candidate windows: Convex `workingHours`, buffers, lead time, advance window, blocked
   dates.
3. Vendor slots: `GET /meetings/{sid}/slots` (cache 60 s, rate-limit).
4. Intersect 2 ∩ 3. Two consumers: `/calendar` (authenticated, pack-gated) and the checkout
   preview (public, ungated).
5. If the vendor is unavailable, fail safe: show fewer slots (or a retry state), never
   invent availability.

### 2.2 Book

1. Student picks a slot in **our UI** (`components/calendar/*`).
2. `POST /api/bookings` (Convex-first coordinator) or the existing Convex mutation path:
   - `sessions.createSession` validates pack active, remaining > 0, pack↔instructor↔student
     match, participant, and `scheduled` count < remaining; resolves a workspace and fails
     if none matches.
3. On success, project to NeetoCal: `POST /bookings` **without**
   `override_availability` — the vendor is the final conflict arbiter.
4. On 201: store `neetoBookingSid`, `calendarSyncStatus: "synced"`.
5. On 409/422 (slot taken): soft-delete/rollback the Convex session and return 409 to the
   student with a "pick another time" state.
6. On 5xx/timeout: keep the Convex session with `calendarSyncStatus: "failed"` and retry.
   This is the safe failure direction — a missing invite, not a phantom session.
7. NeetoCal sends the calendar invite. Our Huckleberry/Resend booking confirmation is
   authoritative and must contain the join link. NeetoCal confirmation/rescheduled/cancelled
   emails stay disabled (configuration/verify; exact API field names unconfirmed). The
   unavoidable Google Calendar student invite remains only as the calendar hold and is not
   authoritative; students/instructors rely on the Huckleberry confirmation for the join
   link and must not treat the Google invite as authoritative (accepted 2026-12-22, §1.2 #6).

### 2.3 Reschedule / cancel

1. Instructor or student acts in our UI.
2. Convex mutation first (`rescheduleSession` / `cancelSession`), audit.
3. Project: `PATCH /bookings/{neetoBookingSid}` (new slot, or `status: "cancelled"`).
4. On failure: mark `calendarSyncStatus: "failed"` and retry; the Convex state remains the
   truth.
5. If the change is made in NeetoCal UI instead, the webhook maps it onto the existing
   session (by `neetoBookingSid`) and audits it. Unknown SID → quarantine.

### 2.4 Complete / no-show

1. Completion is a Convex action (`completeSession`), as today: decrement once, set
   `depleted` at zero, seat → grace + 7 days, renewal reminders.
2. `meeting_ended` / `no_show` / `outcome_changed` webhooks may set vendor metadata and
   prompt completion, but **pack accounting is a Convex decision**. Do not let the vendor
   event decrement a pack by itself.
3. If auto-complete is enabled later, it calls the same idempotent Convex completion
   mutation; it does not create a second accounting path.
4. No-show policy is explicit: today's default is no decrement until an instructor/admin
   marks it.

### 2.5 Availability write

1. Instructor edits our forms (`scheduling-settings-form`, `availability-settings-form`).
2. Convex saves (source of truth).
3. Project to NeetoCal: availability hours, date overrides/blocked ranges, link
   buffers/lead/advance.
4. Nightly reconcile compares Convex → vendor; drift is logged and alerted.
5. If an instructor edits in NeetoCal (B1 escape hatch), the nightly job can surface the
   drift as an admin decision; it does not silently overwrite Convex.

### 2.6 Calendar connection (updated 2026-12-22)

1. Instructor opens the new calendar card, which deep-links to NeetoCal.
2. Instructor connects Google inside NeetoCal. Google OAuth is hosted by NeetoCal; NeetoCal
   never returns or stores Google tokens in Huckleberry (no token custody). A broken
   calendar connection emails the instructor.
3. Authoritative connection status comes from NeetoCal List calendar connections
   (`GET /calendar-connections`, §1.3): per provider `connected`, `needs_reconnecting`, or
   `not_connected`, surfaced in `status.ts` and the admin/instructor status cards (including
   a clear warning when reconnecting is needed). The interim `available_calendars` signal
   remains a fallback only when no authoritative row is available: **empty means not
   connected** (never infer connected from an empty list); non-empty means connected.
   `neetoAvailableCalendarCount` stores only the count (0 = disconnected); provider metadata
   is only a last fallback. Do not guess "connected" from slots reflecting busy time or
   instructor confirmation.
4. Our Google OAuth routes and refresh-token storage are retired only after every active
   instructor is on the NeetoCal path.

---

## 3. File-by-file disposition

Broad grep: **116** files mention calendar/booking/availability/Google. The brief counts
**71** in the decision surface. The tables below cover the primary and high-risk files; the
rest are tests or adjacent references that change only when a listed file changes.

### 3.1 Booking UI and booking routes — keep, rewrite

| File | Today | B2 disposition |
| --- | --- | --- |
| `apps/platform/app/calendar/page.tsx` | Renders packs, `BookSessionForm`, `BookWithGoogle`, upcoming sessions | Keep; remove the Google MVP block; wire `BookSessionForm` to NeetoCal-backed availability; keep pack/upcoming sections |
| `components/calendar/book-session-form.tsx` | Calls `sessions.createSession`; no calendar event | **Keep**; route through the Convex-first coordinator so the session is projected to NeetoCal |
| `components/calendar/calendar-slot-picker.tsx` | Slot grid fed by availability API | **Keep**; feed from NeetoCal slots ∩ Convex rules |
| `components/calendar/book-with-google.tsx` | Google-first MVP UI | Delete; it is the parallel stack B2 rejects |
| `app/api/bookings/route.ts` | Google freebusy → pending lock → Google insert → confirm → rollback | Rewrite as Convex-first coordinator: validate → create session → NeetoCal `POST /bookings` → store SID; remove all Google code |
| `app/api/bookings/route.test.ts` | Tests the Google flow | Rewrite for Convex-first + vendor 409/5xx behavior |
| `app/api/bookings/[id]/route.ts` | Cancel + delete Google event | Rewrite: Convex cancel → NeetoCal `PATCH` |
| `app/api/bookings/[id]/complete/route.ts` | Marks legacy booking complete (second decrement path) | Rewrite or retire after `sessions.completeSession` is the only completion path |
| `app/api/bookings/me/route.ts` | Lists legacy bookings | Retire; sessions lists replace it |
| `app/api/bookings/notify/route.ts` | Resends booking emails | Keep as our booking email; remove legacy-booking assumptions |
| `app/api/bookings/series/route.ts` | Series booking | Re-scope or retire; series is not in the B2 v1 |
| `components/instructor/book-session-dialog.tsx` | Instructor books for a student | Keep; use the same Convex-first coordinator |
| `app/api/instructor/students/[studentId]/sessions/route.ts` | Instructor books for student via `createSession` | Keep; add NeetoCal projection |
| `app/api/webhooks/neetocal/route.ts` | **new** | Signature verify → ledger → map to existing session / reconcile; never creates a session |

### 3.2 Availability and scheduling settings — keep, push

| File | Today | B2 disposition |
| --- | --- | --- |
| `app/instructor/availability/page.tsx` | Timezone/hours form, buffer/lead form, Google card, preview | Keep the page; replace the Google card with a NeetoCal calendar/sync card; keep the forms |
| `components/instructor/scheduling-settings-form.tsx` | Edits timezone + working hours; copy says Google filters slots | Keep; update copy; save to Convex and push to NeetoCal |
| `components/instructor/availability-settings-form.tsx` | Buffers, lead, advance, blocked dates (stored, unenforced) | Keep and **enforce** in Convex; push to NeetoCal link settings |
| `components/instructor/instructor-availability-preview.tsx` | Wraps checkout preview | Keep; source from NeetoCal slots |
| `app/api/instructor/settings/route.ts` | GET/PATCH scheduling settings | Keep; after save, enqueue projection to NeetoCal |
| `app/api/instructors/[instructorId]/availability/route.ts` | Public Google freebusy + working hours; 500-slot cap | Keep the shape; replace Google with NeetoCal slots/busy read; add cache + rate limit |
| `app/api/instructors/[instructorId]/availability-preview/route.ts` | Preview slots for checkout | Keep; same NeetoCal-backed source |
| `app/api/instructors/[instructorId]/availability-preview/route.test.ts` | Tests the above | Update for the NeetoCal source |
| `lib/queries/use-availability.ts` | React Query hooks | Keep; update the API contract only if needed |
| `lib/queries/api-client.ts` | Booking/availability/Google methods | Keep booking/availability; remove Google methods; add NeetoCal status |
| `lib/queries/query-keys.ts` | Cache keys | Keep availability keys; remove Google keys |

### 3.3 Google OAuth and credential custody — retire at cutover

| File | Today | B2 disposition |
| --- | --- | --- |
| `lib/google.ts` | OAuth client, auth URL, calendar client | Delete at P6 |
| `lib/google-credentials.ts` | Fetches refresh token via Convex HTTP key | Delete |
| `app/api/auth/google/route.ts` | Starts OAuth | Delete |
| `app/api/auth/google/callback/route.ts` | Exchanges code, stores token | Delete |
| `app/api/auth/google/disconnect/route.ts` | Clears token | Delete |
| `app/api/google/calendars/route.ts` | Lists calendars | Delete |
| `app/api/google/calendars/select/route.ts` | Saves event/availability calendars | Delete |
| `lib/queries/use-google-calendar.ts` | Calendar hooks | Delete |
| `components/settings/google-calendar-card.tsx` | Connect/reconnect/disconnect | Replace with `neetocal-calendar-card.tsx` (status, deep link) |
| `components/instructor/google-calendar-status.tsx` | Connected/not-connected badge + banner | Replace with NeetoCal status |
| `convex/http.ts` (`httpGetInstructorGoogleCredentials`) | Serves refresh token | Delete after the last Google consumer |
| `convex/schema.ts` (`googleCalendarId`, `googleRefreshToken`, `googleAvailabilityCalendarIds`) | Instructor fields | Keep during widen; narrow after one full pack cycle |
| `packages/db/src/schema/instructorIntegrations.ts` | Postgres mirror with Google columns | Stop writing; narrow in a later DB migration |

### 3.4 Sessions, workspace, instructor views — keep as system of record

| File | Today | B2 disposition |
| --- | --- | --- |
| `convex/sessions.ts` | Create/complete/reschedule/cancel; real booking path | Keep; add vendor projection fields/status, idempotent completion; keep `createSession` validation |
| `convex/bookings.ts` | Legacy Google-first bookings; `complete` decrements by email | Freeze at cutover; do not migrate rows; delete after a pack cycle |
| `convex/bookings.archive.test.ts` | Legacy tests | Keep until deletion |
| `convex/schema.ts` (`sessions`, `sessionPacks`, `bookings`) | Source schema | Add NeetoCal ids/status; keep legacy fields during widen |
| `convex/sessionPacks.ts` | Pack mutations incl. `setRemainingSessions`, `setSessionPackTotals` | Reuse; add `setAccessReviewDate` + audit |
| `convex/lib/sessionWorkspace.ts` | Resolves workspace | Keep |
| `app/sessions/SessionsContent.tsx` | Student session list | Keep; add `N of M` + access review |
| `app/instructor/sessions/sessions-list-client.tsx` | Instructor session list | Keep |
| `app/instructor/sessions/sessions-calendar-view.tsx` | Read-only month grid | Keep |
| `components/instructor/session-actions.tsx` | Complete/cancel/reschedule | Keep; cancel/reschedule also project to NeetoCal |
| `components/instructor/student-detail.tsx` | Student + pack + sessions | Keep; fix "Pack expires" copy and totals |
| `app/api/instructor/sessions/[sessionId]/route.ts` | Cancel + delete Google event | Replace Google delete with NeetoCal `PATCH` |
| `app/api/instructor/sessions/[sessionId]/email-preview/route.ts` | Session-change email preview | Keep if our emails remain primary (B2) |

### 3.5 Checkout, onboarding, navigation, email

| File | Today | B2 disposition |
| --- | --- | --- |
| `app/checkout/page.tsx` | Renders `AvailabilityPreview` | Keep; preview now reads NeetoCal ∩ Convex |
| `components/checkout/availability-preview.tsx` | Calls preview API | Keep; contract unchanged |
| `components/onboarding/onboarding-gate-banner.tsx` | Student questionnaire gate | Keep unchanged |
| `app/instructor/onboarding/page.tsx` | Instructor onboarding; calendar setup referenced | Replace Google-connect step with "Connect calendar in NeetoCal" + link-ready status |
| `components/navigation/protected-layout.tsx` | Renders onboarding banner | Keep |
| `components/navigation/onboarding-banner-visibility.test.ts` | Banner tests | Keep |
| `app/settings/page.tsx` | Admin-only Google card | Replace with NeetoCal card |
| `lib/emails/booking-email.ts` | Booking confirmation/instructor notification | Keep; ours remain primary |
| `packages/emails/src/booking.ts` | Shared booking templates | Keep |
| `packages/emails/src/session-changes.ts` | Reschedule/cancel emails | Keep; suppress vendor equivalents |
| `src/trigger/booking-notifications.ts` | Sends booking emails | Keep |
| `src/trigger/session-change-notifications.ts` | Sends session change emails | Keep |

### 3.6 Convex additions

| File | Change |
| --- | --- |
| `convex/neetocal.ts` | **new** — webhook ledger, session mapping, reconciliation helpers, sync state, quarantine |
| `convex/neetocalProjection.ts` | **new** — outbound projection state/retry bookkeeping (network calls stay in Next routes/actions, not mutations) |
| `convex/schema.ts` | Add `neetocalWebhookEvents`; optional instructor/session fields; indexes |
| `convex/instructors.ts` | Add NeetoCal ids/status to admin-safe queries; keep public profile stable |
| `convex/sessionPacks.ts` | Add `setAccessReviewDate`; audit pack edits |
| `convex/crons.ts` | Register reconcile job (15 min) and nightly availability reconcile |
| `convex/http.ts` | Add internal endpoints only if a server route needs sync state; no Google token endpoint |

### 3.7 HUC-194 remainder

| Surface | File | Change |
| --- | --- | --- |
| Calendar pack card | `app/calendar/page.tsx` | `N of M remaining` + consistent access-review date |
| Student sessions | `app/sessions/SessionsContent.tsx` | Pack summary with remaining/total |
| Instructor students | `app/instructor/students/page.tsx` | Shared date formatter; "Access review" label |
| Instructor student detail | `components/instructor/student-detail.tsx` | "Access review", not "Pack expires" |
| Admin students | `app/admin/students/page.tsx` | Shared date formatter + edit pack action |
| Admin packs | `app/admin/packs-with-sessions/page.tsx` | Shared date formatter + edit action |
| Admin orders | `app/admin/orders/page.tsx` | Shared date formatter |
| Admin instructor list | `app/admin/admin-instructors-section.tsx` | Shared date formatter |
| Admin instructor edit | `app/admin/instructors/[id]/edit/sections/` | Add NeetoCal sync/status section |
| Shared helper | `apps/platform/lib/format-date.ts` | **new** — explicit-timezone date-only formatting + tests |

### 3.8 Leave alone

`lib/timezone.ts`, `lib/timezone.test.ts`, `lib/timezones.ts`, `app/api/video/*`,
`lib/video/*`, recording retention, `convex/workspaces.ts`, landing copy (text updates only
if it promises native Google), terms/privacy (separate review).

---

## 4. Phased PR plan — staging first

Every PR merges to `staging`, deploys, passes its checklist, then promotes to `main`. Flags
default off in production. Each PR is independently revertible.

| PR / phase | Scope | Flag | Exit criteria |
| --- | --- | --- | --- |
| **A. HUC-194** | Date formatter, `N of M`, admin pack edit + audit | none | Non-UTC tests pin the date; edit leaves an audit row; no schema drop |
| **B. P1 scaffold** | Schema widen, NeetoCal client/signature, webhook receiver (reconcile-only), flags, health, tests | `NEETOCAL_ENABLED`, `NEETOCAL_WEBHOOK_ENABLED` off | HMAC/replay/quarantine tests; no session writes |
| **C. P1 provisioning** | Team member/link from template; push hours/buffers/lead/advance/blocked dates; nightly reconcile; instructor status card | `NEETOCAL_SYNC_ENABLED` | One-instructor canary; vendor matches Convex; drift report clean |
| **D. P2 shadow booking** | Convex create → NeetoCal `POST /bookings` in shadow/allowlist; store SID; 409 rollback; 5xx retry state | `NEETOCAL_BOOKING_WRITE` allowlist | No UI change; vendor bookings match sessions; no orphan sessions |
| **E. P3 slots** | Read slots from NeetoCal for allowlisted instructors; enforce lead/buffer/blocked dates in Convex; cache/rate-limit | `NEETOCAL_BOOKING_READ` same allowlist | Slots equal Convex rules ∩ vendor busy; Google fallback remains |
| **F. P4 webhooks** | Map confirmed/rescheduled/cancelled/no-show/meeting-ended/outcome; quarantine; admin health; reconcile alerts | `NEETOCAL_WEBHOOK_WRITE` allowlist | Changes in NeetoCal UI map correctly; unknown SID never creates a session |
| **G. P5 cutover** | Full roster; remove `BookWithGoogle`; delete Google OAuth/calendar routes/card; suppress vendor client email; keep our booking UI/emails | `NEETOCAL_BOOKING_ENABLED` | Staging E2E: book → invite → complete → decrement; one email; no Google credentials |
| **H. P6 cleanup** | Freeze legacy `bookings` reads; narrow Google fields after a pack cycle; ship `.ics` export | — | 30 days zero legacy reads; portable exit path |

**P0 spike is a gate for C–H, not B.** A and B can ship without account access. D may ship
in shadow with fixtures only; live projection needs the account.

### PR A detail

1. **Date discrepancy.** Access review is a date, not an instant. `toLocaleDateString()` on a
   UTC millis differs between the server component (UTC) and client pages (local). Add
   `formatAccessReviewDate(ms, timeZone = "UTC")`, use it on every surface in §3.7, and pin
   `2026-12-04T00:00:00Z → 12/04/2026` under a non-UTC `TZ`.
2. **Admin edit.** Add `PackEditor` to `/admin/students` and `/admin/packs-with-sessions`.
   Reuse `setRemainingSessions` / `setSessionPackTotals`; add `setAccessReviewDate`. Admin
   only, reason required, optimistic concurrency, audit row. Do not reopen refunded/closed
   packs without an explicit path.
3. **Student view.** Show `N of M remaining` + access-review date on `/calendar`,
   `/sessions`, and the workspace summary. Past the date, keep the pack bookable and do not
   label it expired (sessions are never forfeited at access review).

### PR B detail (no account)

- `lib/neetocal/config.ts` — subdomain, API key, webhook secret, template id, flags; typed
  "not configured" error instead of empty network calls.
- `lib/neetocal/client.ts` — `neetoFetch`, `X-Api-Key`, 10 s timeout, retry 429/5xx with
  jitter, redact secrets/PII.
- `lib/neetocal/signature.ts` — HMAC-SHA256 over raw body, `sha256=<hex>`, timing-safe.
- `app/api/webhooks/neetocal/route.ts` — raw body first, 1 MB cap, 401 on bad signature,
  ledger record, dispatch; 5xx only for transient failures so the vendor retries.
- `convex/neetocal.ts` — `recordWebhookEvent`, `markWebhookEvent`, `quarantineWebhookEvent`,
  `getNeetoCalStatus`.
- Tests: known HMAC vector, tampered/missing header, replay, oversized body, quarantine.

---

## 5. UX per user type (B2)

### Student

- **`/calendar`**: pack card (`3 of 4 remaining`, access review), our slot picker, upcoming
  sessions. Availability now reflects Google + Outlook + iCloud through NeetoCal.
- Huckleberry/Resend booking confirmation is **authoritative and must contain the join
  link**. The unavoidable Google Calendar student invite remains only as the calendar hold
  and is **not authoritative**; rely on the Huckleberry confirmation for the join link and
  do not treat the Google Calendar invite as authoritative. NeetoCal client emails stay
  disabled (accepted 2026-12-22).
- If the vendor is down: show "We couldn't load availability — retry" and keep already
  booked sessions visible. Never hide the session list behind the vendor.
- `/sessions`: list stays; add `N of M` + access review.
- Checkout: keep the preview; label it as an estimate ("Next available times") and cache it.
- No second login for students.

### Instructor

- **`/instructor/availability`**: keep timezone/hours/buffers/lead/advance/blocked-date
  forms. Add a "Calendar & sync" card: connected provider (authoritative List calendar
  connections status, with `available_calendars` fallback only when no list row exists),
  last sync, "Manage in NeetoCal", "Sync now", and a plain-language note that NeetoCal hosts
  Google OAuth and holds calendar credentials, Huckleberry never stores Google tokens, and
  NeetoCal emails the instructor when a connection breaks.
- **`/instructor/settings`**: replace the Google card with the NeetoCal calendar card.
- Onboarding: "Connect your calendar in NeetoCal" replaces "Connect Google Calendar". Show
  a readiness checklist: account/link, calendar connected, timezone, hours.
- Sessions: list/detail/actions stay; reschedule/cancel project to NeetoCal; completion
  remains ours.
- Book for student: keep the dialog; it uses the same Convex-first coordinator.
- One extra NeetoCal login for instructors is the accepted cost; make it a single clear
  step, not a scavenger hunt.

### Admin

- Instructor edit: new Scheduling/Sync section (team member id, link SID, provider, sync
  state, last sync, errors, "Provision link", "Re-sync", "Open in NeetoCal").
- Instructor list: readiness badge (calendar connected / sync failed / link missing).
- Students/packs: `N of M`, consistent access-review date, **Edit pack** (remaining, total,
  date, reason, audit).
- Ops card: webhook last-seen, failures, quarantine count, reconcile diffs, projection
  failures. Alert on signature failures, repeated 5xx, and drift.
- No vendor-first booking surface to administer; the vendor is a projection.

---

## 6. Webhook contract and mapping (reconciliation-only)

### 6.1 Signature

- Header `x-neeto-webhook-signature: sha256=<hex>`.
- HMAC-SHA256 over the **raw body** with the per-webhook secret.
- `timingSafeEqual`; reject missing/malformed in every environment.
- 1 MB body cap; read text before JSON parse.

### 6.2 Event mapping

Exact names/fields must be captured in the spike. Target set from the vendor docs and brief:

| Event | B2 action |
| --- | --- |
| `booking_confirmed` | Match `neetoBookingSid`; set `calendarSyncStatus: "synced"`. If unknown SID → quarantine. Never create a session. |
| `booking_rescheduled` | Patch the matched session time; audit; idempotent if our own PATCH caused it. Unknown SID → quarantine. |
| `booking_cancelled` | Cancel the matched session; audit; no pack decrement. Unknown SID → quarantine. |
| `no_show` | Store vendor status; prompt/allow Convex no-show policy. No automatic decrement by default. |
| `meeting_ended` | Store `vendorMeetingEndedAt`; optionally prompt completion. Pack decrement only through Convex `completeSession`. |
| `outcome_changed` | Store outcome label/notes; no accounting. |
| `payment` / `refund` | Ignore (NeetoCal payments off); log/alert if unexpected. |
| unknown | Quarantine; alert. |

**Vendor delivery behavior (2026-12-21):** NeetoCal retries for ~5 hours, delivery is
**unordered**, and payloads have **no event ID** (the shared booking UUID is not an event
id). Do not trust event ordering or payload age: a webhook is a trigger; before applying
booking state, fetch the latest vendor booking state (`GET /bookings/{sid}`) and reconcile
idempotently against the existing session.

**Idempotency:** `neetocalWebhookEvents` dedupes by raw-body SHA-256 (`bodyHash`), optional
canonical `payloadFingerprint` (stable JSON key order/whitespace, index
`by_payloadFingerprint`) so reordered retry bodies are no-ops, and a genuine vendor event id
only if one ever exists. `sessions.neetoBookingSid` index + per-session accounting ledger
guard mapping/completion. Duplicate delivery is a no-op (no new row/alert/session).

**Quarantine:** unknown SID, missing/ambiguous correlation, conflicting time, unmapped
host/link, stale/out-of-order event, unexpected payment event, unrecognized shape, vendor
error/internal error. Admin can inspect, requeue, or manually map to an existing session
only (reason required, audited); never auto-import/create sessions.

### 6.3 Reconciliation

- Every 15 minutes: for allowlisted instructors, `GET /bookings` by host + time window;
  diff vendor SIDs against `sessions.neetoBookingSid`.
- On a webhook trigger, fetch the latest booking state (`GET /bookings/{sid}`) before
  changing booking/session state; ignore webhook ordering/payload age and dedupe retries
  canonically (vendor retries ~5 hours, unordered, no event ID).
- Nightly: availability push vs vendor read; full booking diff.
- Missing projection at vendor → mark failed, retry; missing session for a vendor booking →
  quarantine/alert; session with no vendor booking → retry projection.
- Record counts in the admin health card.

---

## 7. Data model changes (widen → migrate → narrow)

### Widen (PR B)

```ts
// instructors
neetoTeamMemberId?: string
neetoMeetingSid?: string
neetoAvailableCalendarCount?: number // from available_calendars: 0 = not connected, >0 connected
neetoCalendarProvider?: "google" | "outlook" | "icloud" | "none"
neetoSyncState?: "pending" | "ready" | "failed" | "disconnected"
neetoSyncError?: string
neetoSyncedAt?: number

// sessions
neetoBookingSid?: string
neetoLastEventId?: string
calendarSyncStatus?: "pending" | "synced" | "failed" | "skipped"
calendarSyncError?: string
calendarSyncAttempts?: number
vendorMeetingEndedAt?: number
neetoOutcome?: string

// new
neetocalWebhookEvents: {
  providerEventId?: string
  bodyHash: string
  payloadFingerprint?: string // canonical JSON sha256 (key-order/whitespace independent)
  type: string
  bookingSid?: string
  receivedAt: number
  signatureValid: boolean
  status: "received" | "processed" | "quarantined" | "failed"
  error?: string
  processedAt?: number
  quarantineReasonCode?: string
  mappingSessionId?: Id<"sessions">
  mappedBy?: string
  mappedAt?: number
  rawPayload: string
  rawPayloadRetainUntil?: number
  rawPayloadPurgedAt?: number
}
```

Indexes: `sessions.by_neetoBookingSid`, `instructors.by_neetoTeamMemberId`,
`neetocalWebhookEvents.by_bodyHash`, `by_payloadFingerprint`, `by_bookingSid`,
`by_status_receivedAt`, `by_quarantineReasonCode_receivedAt`,
`by_status_quarantineReasonCode_receivedAt`, `by_rawPayloadRetainUntil`.

**Raw payload retention:** vendor payloads can contain student PII. The ledger stamps
`rawPayloadRetainUntil = receivedAt + 30 days`; a daily cron
(`purge-neetocal-webhook-payloads`) clears `rawPayload` in bounded batches and records
`rawPayloadPurgedAt`. The body hash and classification remain, so idempotency and health
still work after the body is gone.

### Migrate

- No backfill of legacy `bookings` rows.
- Backfill `neetoTeamMemberId`/`neetoMeetingSid` by provisioning each active instructor.
- Push existing hours/buffers/lead/advance/blocked ranges once; record a marker so re-runs
  are no-ops.
- Backfill future `scheduled` sessions only (`scheduledAt > now + 1 day`) with
  `override_availability: true` + a correlation field; dry-run → one-instructor canary →
  rest. Completed/canceled/past rows are not pushed.
- JSON report is the acceptance artifact.

### Narrow (after one full pack cycle)

- Stop reading/writing Google refresh tokens, calendar ids, and `googleEventId`.
- Drop legacy `bookings` rendering and reads; back up the table before deleting.
- Narrow Postgres `instructor_integrations` Google columns in a separate DB migration.

---

## 8. HUC-194 remainder

### 8.1 Access-review date (12/3 vs 12/4)

Cause shape: the same UTC timestamp rendered by `toLocaleDateString()` on a server component
(UTC) and a client page (local). It is a formatting bug, not a data bug. Add
`formatAccessReviewDate` with an explicit timezone and use it everywhere. Do not add a day.
Tests must pin the boundary under `TZ=America/Los_Angeles`.

### 8.2 Admin edit UI

`PackEditor` on the two admin surfaces; remaining, total, access-review date, required
reason. Reuse existing pack mutations; add `setAccessReviewDate`; admin-only, optimistic
concurrency, audit row with actor/before/after/reason. No silent edits.

### 8.3 Student sees remaining only

Show `N of M remaining` + access-review date on `/calendar`, `/sessions`, and workspace.
Keep the pack bookable past the date; do not label it expired.

---

## 9. Risks and mitigations

| # | Risk | Sev | Mitigation |
| --- | --- | --- | --- |
| R1 | **Missing invite, not phantom booking.** Convex commits first; a vendor failure means no calendar event. | Medium | `calendarSyncStatus: "failed"` + retry + admin alert; never roll back the session for a projection failure |
| R2 | **Webhook payload / correlation id unknown; retries ~5h, unordered, no event ID.** | High | Dedupe raw body hash + canonical `payloadFingerprint`; map by stored `neetoBookingSid`; quarantine unknown; fetch latest booking state (`GET /bookings/{sid}`) before applying state; never trust event order/age; reconcile periodically |
| R3 | **Slot conflict at the vendor.** Convex accepted, vendor says taken. | Medium | `POST` without `override_availability`; on 409/422 soft-delete session and return 409; UI reopens picker |
| R4 | **Availability drift.** Our forms and NeetoCal disagree. | Medium | Push on save + nightly reconcile; alert; Convex rules also enforced at booking time |
| R5 | **Duplicate emails / invites.** Vendor confirmation/rescheduled/cancelled emails and unavoidable Google student calendar invite. | Medium | NeetoCal confirmation/rescheduled/cancelled emails stay disabled (verify app/template field names); Huckleberry/Resend booking confirmation is authoritative and must contain the join link; **accepted 2026-12-22 (Dee):** Google student invite remains only as the calendar hold, not authoritative; students/instructors rely on Huckleberry confirmation for the join link; count emails in staging |
| R6 | **Reschedule duplicates the event.** | Medium | Spike T3; use `PATCH /bookings/{sid}`; verify the event moves, not copies |
| R7 | **Second login for instructors.** | Medium | Provision team members, branded invite, readiness checklist, admin can re-send |
| R8 | **Public availability route hammering the vendor.** | Medium | 60 s cache, rate-limit, prefer authenticated `/calendar`; checkout preview cached |
| R9 | **Deleting Google too early.** | Medium | Keep Google path behind a flag until full roster + one pack cycle |
| R10 | **Legacy `bookings` double-decrement.** | High if both run | Freeze the legacy route at P5; `sessions.completeSession` is the only completion path |
| R11 | **Pack accounting affected by vendor events.** | High | Webhooks never decrement; completion is a Convex mutation with an idempotency ledger |
| R12 | **Vendor pricing/feature drift.** | Medium | Keep sessions portable; ship `.ics` export as the exit path |
| R13 | **PII to a second processor.** | Medium | DPA/security review; minimize raw payload retention; restrict access |
| R14 | **Admin pack edit misuse.** | Medium | Admin-only, reason required, audit, optimistic concurrency |
| R15 | **Account blocker delays C–G.** | High (schedule) | Ship A+B now; do not guess payload/config; keep the spike as the gate |

---

## 10. Account blocker: build now vs after access

### Buildable now

- PR A entirely.
- PR B: config/client/signature/webhook/ledger/quarantine/schema/flags/health + tests.
- Projection state machine and retry bookkeeping with fixtures.
- UI scaffolding: NeetoCal calendar card states (`not configured`, `pending`, `ready`,
  `failed`), readiness checklist copy, admin sync section shell.
- Docs, env placeholders, staging checklist.

### Needs account access

- Real payload capture and mapper field names.
- Team member/link provisioning and template.
- Calendar connection status (Google/Outlook/iCloud).
- Slots read and booking `POST`/`PATCH`.
- Email suppression and invite-body control.
- Sync lag measurement and slots-without-calendar.
- Staging vendor workspace + API key + webhook secret.

### Spike checklist (P0, gates C–H)

| # | Test | Pass condition |
| --- | --- | --- |
| T1 | Provision instructor + link; connect Google and iCloud | Both block slots |
| T2 | Sync lag both directions | Google ≤ 30 min, iCloud ≤ 10 min |
| T3 | Create/reschedule/cancel via API; capture webhooks | Payload carries a correlation id or a custom field we can write; reschedule moves (not duplicates); cancel fires |
| T4 | Inspect invite body | Can carry a workspace URL, or vendor invites can be disabled; no vendor video link |
| T5 | Disable client emails/reminders; book | Zero vendor client emails |
| T6 | Leave Daily.co integration off; book | Booking succeeds with no vendor room |
| T7 | Push hours + blocked range + buffer + lead + advance; read slots | Exactly the pushed rules; blocked day explained |
| T8 | Book with `override_availability`; check `already_overridden` | Usable for backfill without enabling double-booking |
| T9 | Timezone round-trip (DST + half-hour zone) | Matches `lib/timezone.ts` |
| T10 | Connect no calendar; push hours; read slots | Slots offered from availability alone |

Record T1–T10 in the evaluation doc's §7 Progress Log before P1 writes.

---

## 11. Decisions needed

1. **B2 stands** — confirmed 2026-12-14. No vendor-first booking.
2. **Completion authority:** should `meeting_ended` auto-complete via the Convex mutation, or
   only prompt the instructor? (Recommendation: prompt first; auto-complete behind a flag.)
3. **No-show accounting:** default no decrement until an instructor/admin marks it.
4. **Booking email:** Huckleberry/Resend remains authoritative and its confirmation must
   contain the join link; NeetoCal confirmation/rescheduled/cancelled emails stay disabled.
   **Accepted 2026-12-22 (Dee):** the unavoidable Google Calendar student invite remains
   only as the calendar hold and is not authoritative; students/instructors rely on the
   Huckleberry confirmation for the join link and must not treat the Google invite as
   authoritative (§1.2 #6).
5. **Availability editor:** ours remains the editor (B2); NeetoCal's editor is the B1 escape
   hatch. If an instructor edits there, reconcile/alert rather than silently overwrite.
6. **Vendor booking limits:** use only as a secondary abuse guard; never as the pack gate.
7. **Link model:** one scheduling link per instructor (recommended) vs a shared workspace
   link with host selection.
8. **Instructor identity:** confirm `instructors.email` is unique and populated for every
   active instructor; define the fallback.
9. **Checkout preview:** keep it (recommended) and label it as an estimate; drop only if the
   vendor slots API is too slow/rate-limited.
10. **Admin pack edit:** admin-only, reason required, audit (recommended).
11. **Freeze lift:** approve the P1/P2 file list after the spike.

---

## 12. Verification and acceptance

### Unit / integration (no vendor)

- Signature: valid, invalid, missing, malformed, oversized.
- Ledger: duplicate delivery no-op; raw-body hash stable.
- Mapping: confirmed/rescheduled/cancelled map to an existing session; unknown SID is
  quarantined; no session creation from a webhook.
- Completion: idempotent decrement; no decrement from `meeting_ended` unless the Convex
  completion mutation runs.
- HUC-194: date boundary under non-UTC; admin edit audit; student `N of M`.

### Staging end-to-end

1. Student books in our UI; Convex session + vendor booking + invite; one confirmation email.
2. Reschedule in our UI; Convex first, vendor moves the event; one email.
3. Cancel in our UI; Convex cancels, vendor deletes; no pack decrement.
4. Complete; pack decrements once; renewal/grace unchanged.
5. Vendor slot conflict (409) reopens the picker and leaves no session.
6. Vendor 5xx leaves the session with `calendarSyncStatus: "failed"` and retries; no phantom
   vendor booking.
7. Edit in NeetoCal UI; webhook maps to the session; unknown SID quarantined.
8. Reconcile finds no diffs for 24 h.
9. Instructor connects iCloud/Outlook in NeetoCal; slots block correctly.
10. Google OAuth routes are gone; no refresh token is read/written.
11. Access-review date matches on student, instructor, admin.
12. Admin pack edit updates the student view and leaves an audit row.

### Production gate

- One-instructor canary 5 business days; zero unexplained diffs, zero duplicate decrements,
  zero signature failures.
- Promote in cohorts with the allowlist; keep the Google path deployable until one full pack
  cycle completes.
- Keep legacy `bookings` read-only; no dual booking path.

---

## 13. Appendix

### 13.1 Vendor endpoints

Base: `https://{subdomain}.neetocal.com/api/external/v2`, header `X-Api-Key`.

| Need | Endpoint |
| --- | --- |
| Provision/update instructor | `POST /team-members`, `PATCH /team-members/{id}` |
| Create/update link | `POST /meetings`, `PATCH /meetings/{sid}` (accepts `cancellation_lead_time` / `rescheduling_lead_time` minutes, min 0) |
| Update template | `PATCH /meeting-templates/{id}` (accepts `cancellation_lead_time` / `rescheduling_lead_time` minutes, min 0; `template_id` propagates) |
| Availability | `POST`/`PATCH /availabilities`, date overrides |
| Slots | `GET /meetings/{sid}/slots?time_zone&year&month[&day]` |
| Empty-day reasons | `GET /meetings/{sid}/slots/unavailable` |
| Bookings | `GET /bookings`, `GET /bookings/{sid}`, `POST /bookings`, `PATCH /bookings/{sid}` |
| List calendar connections (authoritative) | `GET /calendar-connections` — optional query `emails[]` (<=50, repeated per email), `page_number` (default 1), `page_size` (default 30); response `{ calendar_connections: [{ name, email, google_calendar, outlook, icloud }], pagination: { total_records, total_pages, current_page_number, page_size } }`; statuses `connected | needs_reconnecting | not_connected` |
| Calendar preferences | `GET`/`PATCH /calendar-preferences` — fields `override_calendars`, `event_add_calendar_ids`, `override_conflict_check_calendars`, `conflict_check_calendar_ids`; fallback signal `available_calendars` (empty = not connected) only when no List calendar connections row exists; busy statuses `busy`, `oof` |
| Booking limits (secondary) | `GET`/`PATCH /booking-limits/...` |
| Latest booking state | `GET /bookings/{sid}` — authoritative refresh after webhook trigger (retries ~5h unordered, no event ID) |
| Provisioning defaults | Template/link defaults: `duration` 60, `after_buffer_time` 15, `lead_time` 1440, `schedulable_range_type` `number_of_days_into_the_future`, `number_of_schedulable_days_into_the_future` 30; `template_id` propagates; `cancellation_lead_time`/`rescheduling_lead_time` 720 sent via `PATCH /meetings/{sid}` and `PATCH /meeting-templates/{id}`; API cancellations still bypass cutoff so Huckleberry enforces 12h before API |

### 13.2 Environment variables (placeholders only)

```env
NEETOCAL_SUBDOMAIN=<WORKSPACE_SUBDOMAIN>
NEETOCAL_API_KEY=<COPY_FROM_NEETOCAL_ADMIN>
NEETOCAL_WEBHOOK_SECRET=<COPY_FROM_NEETOCAL_WEBHOOK>
NEETOCAL_TEMPLATE_ID=<SCHEDULING_LINK_TEMPLATE_ID>
NEETOCAL_ENABLED=false
NEETOCAL_SYNC_ENABLED=false
NEETOCAL_WEBHOOK_ENABLED=false
NEETOCAL_BOOKING_WRITE=<COMMA_SEPARATED_INSTRUCTOR_IDS_OR_NONE>
NEETOCAL_BOOKING_READ=<COMMA_SEPARATED_INSTRUCTOR_IDS_OR_ALL>
NEETOCAL_BOOKING_ENABLED=false
```

Never commit values. Staging and production use separate workspaces/keys/secrets.

### 13.3 Surface count

- Broad grep: 116 files; decision surface: 71.
- Retired at P6 (approx.): six `/api/bookings/*` Google paths (1,004 lines),
  `lib/google.ts` (72), `lib/google-credentials.ts` (30), `use-google-calendar.ts` (126),
  `book-with-google.tsx` (256), and the Google branches in the two availability routes.
- Kept: our booking UI, availability forms, `convex/sessions.ts`, session lists/views,
  workspace, Daily/recording, timezone helpers, booking and pack emails.

### 13.4 Reference

- Decision: `docs/plans/2026-12-07-neetocal-booking-evaluation.md` §6.2, §7.
- Orientation: `docs/plans/neetocal-briefing.md` §4–§7.
- Repo rules: root `AGENTS.md` (review gate, secrets, naming), `apps/platform/AGENTS.md`.
