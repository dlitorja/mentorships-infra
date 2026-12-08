---
name: NeetoCal Booking Evaluation — Replace vs Integrate
overview: Evaluates replacing the platform's calendar/availability/booking implementation with NeetoCal, or integrating NeetoCal as an availability and external-calendar projection behind Convex. Contains the decision brief, data/identity/sync model, migration and rollback plan, and open risks. No booking code is changed by this document.
status: decided — integrate (B2). Recorded 2026-12-07; the P0 spike is still required before any P1 work.
primary_app: apps/platform
todos:
  - id: approve-evaluation-questions
    owner: user
    phase: 0
    content: Answer the decision-owner questions in §6.2 (Q1–Q9) so the spike has a fixed target
    status: done
  - id: vendor-spike
    owner: agent
    phase: 0
    content: Run the hands-on NeetoCal spike in §6.3 and capture the webhook payload, metadata round-trip, iCloud/Google sync lag, and calendar-invite body
    status: pending
  - id: decide-replace-or-integrate
    owner: user
    phase: 0
    content: Choose Replace (A) / Integrate (B2) / Native (C) using the kill criteria in §3.4
    status: done
---

# NeetoCal Booking Evaluation

**Status:** **decided — B2 (integrate: Convex authoritative for availability and
booking; NeetoCal is an availability + external-calendar projection).** Recorded
2026-12-07. No booking code has been changed, and the freeze in §0 constraint 1 holds until P2
(§5.2). The decision does **not** substitute for the P0 spike: P1 is gated on T1–T10
passing the six kill criteria in §3.4, and T3 failing still ends the arc (§3.6 #4).

**Written:** 2026-12-07, against `main` at `12e2a3cf` (`feat(workspaces): open the
mentorship with a kickoff message`). Working tree carried another session's
uncommitted marketing/payments changes at the time of writing; nothing in this
document depends on them.

**Supersedes the conclusion of the NeetoCal section in** `mentorships-booking-v1-spec.md`
(the 2026-11-12 draft, supplied as an attachment rather than committed to the repo).
That section assumed NeetoCal could only be a *stopgap* because a public NeetoCal
booking link cannot enforce Convex session-pack gating. The documented API surface in
§2.2 makes that assumption wrong: gating can stay hard in Convex even with NeetoCal in
the loop. The native-build recommendation in v1 is **not** superseded — it is
re-scoped in §3.2.

---

## 0. Constraints (non-negotiable for this evaluation)

1. **Booking code is frozen.** Nothing under `apps/platform/app/calendar/`,
   `apps/platform/components/calendar/`, `apps/platform/app/api/bookings/`,
   `apps/platform/app/api/instructors/*/availability`, `convex/sessions.ts`, or
   `convex/bookings.ts` changes until this document is decided.
2. **`instructor` / `student` naming.** No `mentor` / `mentee` anywhere, including
   vendor field names we surface in our own UI. NeetoCal's "host" / "client" maps
   to `instructor` / `student` in our code.
3. **Clerk untouched.** No Clerk provider, env var, proxy, or dashboard change. No
   Clerk-based SSO into NeetoCal. Identity mapping uses `instructors.email` and
   `users.email`, not Clerk subjects.
4. **Convex remains the source of truth** for who may book what, when, and against
   which session pack. Any design where a vendor can create a bookable session that
   Convex does not own is rejected.
5. **`staging → main` promotion.** Note that staging does not exist yet
   (`docs/runbooks/environment-cutover.md` is still a runbook; there is no `staging`
   branch, workflow, or second Convex project). §5.6 states how that shapes this work.
6. **Payments and refunds out of scope.** No NeetoCal payment, package, or checkout
   feature is enabled, ever. That includes NeetoCal's own "Packages" product — it
   would become a second entitlement ledger.

---

## 1. What the current implementation actually is

Verified by reading the files, not from the plan docs. The single most important
finding is that **there are two independent booking stacks that both write to
session packs**.

### 1.1 Stack one — `sessions` (the real one)

| Concern | Where | Behaviour |
| --- | --- | --- |
| Create | `convex/sessions.ts:589` `createSession` | Validates pack `active`, `remainingSessions > 0`, `pack.instructorId`/`pack.userId` match the args, caller is the student or the instructor, `scheduled` count < remaining. Resolves a workspace (`resolveWorkspaceForNewSession`) and **fails if none matches**. Inserts with `workspaceId`, `status: "scheduled"`, per-party consent defaults. |
| Consume | `completeSession` (~line 700) | Decrements `remainingSessions` on completion, flips pack to `depleted` at zero, moves the seat to `grace` + 7 days, schedules renewal reminders. |
| Reschedule | `rescheduleSession:819` | Instructor-only. Patches `scheduledAt` **only**. Does not touch Google Calendar. |
| Cancel | `cancelSession:780` | Instructor-only, `scheduled` only, sets `canceledAt`/`cancelReason`. |
| Video | `POST /api/video/rooms` | Daily room is created **lazily when someone joins**, named `videoRoomNameForSession(sessionId)`. Booking does not create a room. |
| Reminders | `src/trigger/session-change-notifications.ts` → `convex/http.ts:3882` `/session-notifications/reminder-window` | Trigger.dev fans out email reminders from Convex-owned rows. |
| Workspace link | `sessions.workspaceId` | Already set at creation, already rendered by workspace surfaces. |

### 1.2 Stack two — `bookings` (Google-first MVP, parallel)

| Concern | Where | Behaviour |
| --- | --- | --- |
| Create | `convex/bookings.ts:22` `createPending` | Idempotency by `instructorId + start + end`. Writes `status: "pending"` as a lock. Blocks when the caller's only workspace pair with the instructor is archived/ended (`WORKSPACE_*_FOR_BOOKING`). **Does not validate a session pack at all.** |
| Confirm | `convex/bookings.ts:181` | Attaches `eventCalendarId` + `googleEventId`, `status: "confirmed"`. |
| Consume | `convex/bookings.ts:229` `complete` | Looks up the student by **email**, finds their active pack, and decrements it — a second, independent decrement path. |
| HTTP | `app/api/bookings/route.ts` | 409 if the instructor has no Google refresh token → freebusy → pending lock → `calendar.events.insert` with `sendUpdates: "all"` → confirm → rollback (cancel booking + delete event) on failure. |
| Series | `app/api/bookings/series/route.ts` | Up to 3 weekly follow-ups, DST-safe local-time arithmetic, per-slot skip reasons. |

`apps/platform/app/calendar/page.tsx` renders **both** stacks on the same page
(`BookSessionForm` for `sessions`, `BookWithGoogle` for `bookings`). A student can
create a row in either table. Only `sessions` rows reach the workspace and the call
surface.

> **This is the actual reason a "replace with NeetoCal" is risky.** We would not be
> replacing one booking system; we would be adding a third source of truth next to
> an existing duplication that already has two pack-decrement paths.

### 1.3 Availability: Google is load-bearing, not optional

The v1 spec says "no external calendar is required to book". That is not true today.

- `GET /api/instructors/[instructorId]/availability` is **public, unauthenticated**,
  and returns `409 GOOGLE_CALENDAR_NOT_CONNECTED` when the instructor has no refresh
  token. Its own header comment says *"Google Calendar is the source of truth for
  availability."*
- Slot generation is `freebusy` minus busy windows, then filtered by
  `instructor.workingHours` + `instructor.timeZone`. It caps at 500 slots and 31 days.
- **`bufferMinutesBetweenSessions`, `minBookingLeadMinutes`, `maxBookingAdvanceDays`,
  and `blockedDateRanges` are stored but not enforced by this route.** They are
  editable in the UI (`availability-settings-form.tsx`) and are not read by either
  booking path. A student can book inside the lead time or on a blocked date today.
- `POST /api/bookings` also 409s without a refresh token, so **both** booking stacks
  require Google. There is no calendar-free path in production.

### 1.4 Gaps that a vendor decision must account for

- No `.ics` export anywhere (the workspace scheduling plan's Phase 3 is unbuilt).
- No `scheduleForWorkspace` mutation; the workspace scheduling plan is still
  `status: proposed` and only its `workspaceId` widening landed.
- No cohort/group session model in code (`grep -ri cohort convex apps/platform` finds
  only a test fixture string), despite the v1 spec's cohort acceptance criteria.
- Reschedule drifts Google Calendar: the only Google write on the platform session
  path is `calendar.events.delete` on cancel
  (`app/api/instructor/sessions/[sessionId]/route.ts:137`). Nothing patches the event.
- Google OAuth app verification for the `calendar` scopes is a standing compliance
  cost that only exists because we hold the tokens ourselves.

---

## 2. What NeetoCal actually provides

Checked against vendor documentation on **2026-12-07**. Vendor claims are marked as
such; everything in §2.2 is from published API reference pages, not marketing copy.

### 2.1 Commercials

| Plan | Price | Includes |
| --- | --- | --- |
| Free | $0 | Unlimited scheduling links, bookings **and users**; API keys; webhooks; automation rules; Daily.co/Zoom/Meet/Teams/Jitsi/Whereby; Google/Outlook/iCloud calendar sync; group meetings; packages; round-robin; SSO (JWT) |
| Pro | $5/user/mo or $30/user/yr | Branding removal + custom CSS. Nothing else. |

At ~14 instructors: **$0**, or $420/yr if every seat removes branding. No per-seat
meter that grows with the roster. This is the only shortlisted vendor where adding
instructors costs nothing (Cal.com Teams ≈ $2,016/yr at the same roster).

### 2.2 API surface (the part that changes the decision)

Base: `https://{subdomain}.neetocal.com/api/external/v2`, header `X-Api-Key`.

| Need | Endpoint | Notes |
| --- | --- | --- |
| Provision instructors | `POST /team-members` (add), `/team-members/{id}` (update/remove) | Scriptable; 14 instructors is a loop. |
| Provision a link per instructor | `POST /scheduling-links` (with `template_id`), `PATCH` to update | One 1:1 link per instructor from one template. |
| **Push availability** | `POST /availabilities`, `PATCH /availabilities/{id}`, `POST /availabilities` for link-scoped, plus date overrides | Weekly hours **and** date-specific block overrides. |
| **Read availability** | `GET /meetings/{meeting_sid}/slots?time_zone=&year=&month=[&day=]` | Per-day map of `start_time` → `{count \| is_available, already_overridden}`. |
| Explain empty days | `GET /meetings/{sid}/slots/unavailable` | Blocking reason per date (holiday, override, booking, calendar event). |
| **Create a booking** | `POST /bookings` | `meeting_slug`, `name`, `email`, `time_zone`, optional `slot_date` + `slot_start_time` (`HH:MM AM/PM`), `host_email`, `form_responses`, `metadata`, `override_availability`. |
| Reschedule / cancel | `PATCH /bookings/{booking_id}` | Reschedule via `slot_date`/`slot_start_time`/`time_zone`; cancel via `status: "cancelled"` + `cancel_reason`. Accepts ID **or** SID. |
| Reconcile | `GET /bookings` (filters: client email, host email, type, start/end), `GET /bookings/{sid}` | |
| Calendar choice | `GET`/`PATCH /calendar-preferences` | Per-link, per-integration calendar selection; response lists the host's calendars. |
| Events | Webhooks on `booking_confirmed`, `booking_rescheduled`, `booking_cancelled`, `booking_requested`, `booking_rejected`, plus automation rules | Signing: HMAC of the payload with a per-webhook secret, sent as **`x-neeto-webhook-signature`**. |

`override_availability: true` "books the requested time even if it is outside the
scheduling link's availability… Available hours, minimum notice, buffer time, booking
limits… holidays, calendar conflicts and existing bookings are ignored." That flag is
what makes **Convex-owned booking with NeetoCal as a projection** possible at all.

### 2.3 Known limitations (vendor-side, not fixable by us)

- **iCloud has no OAuth and no push.** Apple ID + app-specific password, polled.
  Changing the Apple ID password revokes the credential → silent failure until the
  instructor reconnects. Every vendor has this; it is an Apple constraint.
- **Sync lag is polling, not push.** Neeto's help docs claim iCloud ~5 min and
  Outlook ~1 h; a documented ~3 h Google poll would make same-day Google free/busy
  too stale. **Must be measured** (§6.3 T2), not assumed.
- **Webhook payload shape is not documented publicly.** Whether `metadata` (or a
  custom `form_responses` field) round-trips into the payload is unknown and is the
  single highest-risk unknown in this design (§6.3 T3).
- **A second login for instructors.** Hosts need NeetoCal accounts to connect
  calendars. No Clerk SSO (constraint 3), so it is a separate credential and a
  separate onboarding step per instructor. **Under Q3 this is optional if T10 passes**
  (pushed availability alone makes an instructor bookable) and mandatory for everyone
  if T10 fails.

---

## 3. Deliverable 1 — Decision brief

### 3.1 The three viable shapes

| | **A. Replace** | **B. Integrate** | **C. Native (v1 spec)** |
| --- | --- | --- | --- |
| Who renders booking | NeetoCal link | **Platform** (`/calendar`) | Platform |
| Who computes availability | NeetoCal | **NeetoCal, filtered/gated by Convex** | Convex (Google freebusy) |
| Who owns the session row | Convex, written by webhook | **Convex, written by our mutation** | Convex |
| Pack gating | Soft — link can be shared | **Hard — Convex validates before the vendor is called** | Hard |
| Student identity | Email only | **Clerk `identity.subject`, unchanged** | Clerk |
| iCloud/Outlook sync | NeetoCal | **NeetoCal** | Not solved (v1 explicitly excludes Apple) |
| Google token custody | none | **none** (removed from our code) | ours (verification burden stays) |
| Build size | smallest | medium | large |
| Reversibility | medium (vendor becomes the UI) | **high** (vendor is derived state) | n/a |

### 3.2 Recommendation: **B — integrate, with Convex as the booking brain and NeetoCal as an availability + external-calendar projection**

Reasoning, in order of weight:

1. **It removes the actual pain.** Dee's stated problem is Google/Apple calendar
   sync, not slot-picker UI. Only A and B remove it; C does not, because v1
   deliberately excludes Apple and keeps holding Google tokens.
2. **It preserves every invariant we just spent months making correct.** Packs,
   workspaces, archived/ended gating, Daily rooms, reminder emails, and Clerk auth
   all keep working because the `sessions` mutation stays the front door.
3. **It is the only option with a clean rollback.** The session row is ours; the
   vendor booking is a pointer we can delete. A makes the vendor the entry point,
   which cannot be un-shipped without a customer-visible migration.
4. **It deletes fragile code.** `apps/platform/app/api/bookings/*` (freebusy error
   mapping, refresh-token decryption, orphan-event rollback, 202 reconciliation),
   `GET /api/instructors/*/availability` slot generation, and the Google credential
   helpers can all be retired — roughly the entire "calendar sync is the most painful
   part" surface.

**Rejected: A (replace).** The strongest replace variant — one vendor link per
instructor/student pair, booking limit set to the pack balance, OTP-bound email — is
better than the 2026-11-12 draft assumed, and still loses on failure ordering, money
authority, and exit cost. Full argument in §3.5; the short version:

- Pack gating becomes vendor-enforced but vendor-*counted*: bookings created, not
  sessions completed, with no rollover, refund, or grace semantics.
- Student identity becomes an OTP-verified email rather than `identity.subject`, which
  every authorization check in `convex/sessions.ts` assumes.
- The vendor would send its own confirmation and reminders alongside Resend — the
  vendor publishes a help article titled "Why customers may receive two emails after
  booking a meeting".
- NeetoCal's Packages product becomes a competing entitlement ledger, kept disabled only
  by an invariant nobody polices.
- The booking write happens at the vendor first, so a failed webhook leaves a calendar
  invite for a session the platform does not know about.
- `/calendar` becomes a redirect, so the platform loses the only surface where it
  controls the booking narrative (pack balance, workspace link, 24-hour cancellation
  copy).

**Rejected: C (native only).** Correct architecture, solves the wrong problem. It
still requires us to hold Google refresh tokens, still has no Apple path, and still
leaves instructors to maintain calendar connections through our OAuth flow.

### 3.3 Availability authority: Convex writes, NeetoCal reads (B2)

Within B there is a sub-decision that must be explicit:

- **B2 (recommended) — Convex authoritative for availability.** Instructors keep
  using `/instructor/availability`. A sync job pushes `timeZone`, `workingHours`,
  `blockedDateRanges`, and the link-level `bufferMinutesBetweenSessions` /
  `minBookingLeadMinutes` / `maxBookingAdvanceDays` into NeetoCal. NeetoCal's own
  availability editor is treated as read-only for staff.
  - Failure mode is **safe**: a missed push can only *hide* real availability
    (Convex re-validates on book) or *expose* slots Convex then rejects. It cannot
    produce a booking Convex does not know about.
  - One editor, one rule set, existing tests stay meaningful, no instructor
    re-training.
- **B1 — NeetoCal authoritative for availability.** Instructors edit hours in
  NeetoCal (including its mobile app); Convex mirrors for display. Tempting because
  it removes our availability UI from the maintenance surface, but it means Convex
  can no longer enforce lead time/buffer/blocked dates itself, and there is no
  availability-change webhook (only booking events), so we would poll. Keep B1 as a
  **post-launch option** if instructor feedback says "let me manage it in the app".

### 3.4 What the recommendation depends on (kill criteria)

Proceed with B2 only if the spike (§6.3) confirms all of:

1. A signed webhook can be correlated to a specific Convex `sessionId` — via
   `metadata`, or via a hidden `form_responses` field with a custom field code.
2. `PATCH /bookings/{id}` actually reschedules (not cancels-and-recreates) so the
   Google/iCloud event is updated rather than duplicated.
3. Measured iCloud sync lag ≤ 10 min and Google sync lag ≤ 30 min for same-day
   changes.
4. The calendar invite body can carry a platform URL (or NeetoCal's invite can be
   disabled in favour of our own email/`.ics`).
5. Client-facing NeetoCal emails and reminders can be fully disabled per link.
6. NeetoCal's Daily.co integration can be left **off** without breaking booking.

If (1) fails, B2 degrades to email+timestamp reconciliation, which is ambiguous and
should not ship. If (3) fails, the value proposition collapses and **C becomes the
correct answer** — do not buy a vendor for stale calendar data.

### 3.5 Why not replace — the detailed case

The first pass rejected (A) with a list of consequences. That under-sold the strongest
version of replace, so this section evaluates it properly.

**The strongest replace variant.** One NeetoCal scheduling link per (instructor,
student) pair, provisioned by us, with the link's booking limit set to the pack's
remaining sessions, plus per-link OTP email verification. NeetoCal exposes all three
(`booking-limits/update-scheduling-link`, one-time links, client email verification via
OTP). That makes pack gating **vendor-enforced**, not a UI hint, and binds the booker's
email to the student. It is materially better than the public-link model in the
2026-11-12 draft, and it is the variant worth arguing about.

It still loses. Reasoning, ordered by weight:

1. **Failure ordering.** Replace commits at the vendor first: an invite lands in both
   calendars, then a webhook tells Convex. A dropped or unusable webhook leaves a
   *phantom booking* — an invite for a session with no Convex row, no workspace, no
   Daily room, no pack decrement, no reminder. It cannot be un-sent; it can only be
   cancelled after the student has seen it. Integrate commits in Convex first, so a
   vendor failure produces a *missing invite* — silent, retryable, non-contradicting.
   Both models have a distributed write; only one puts the failure on the harmless side.
2. **The repo already contains the counter-example.** `convex/bookings.ts` exists
   because a Google-first MVP was built beside the session model, and it left two
   pack-decrement paths (`sessions.completeSession` and `bookings.complete`, reachable
   via `/api/bookings/[id]/complete`). Replace recreates that shape with the second
   ledger outside the repo, where no migration or data repair can reach it.
3. **Replace saves less than it appears.** The expensive surface is not the picker; it
   is packs, workspace resolution, archive/ended gating, Daily + consent + B2 transfer,
   reminders, and completion accounting. Replace still needs a Convex `sessions` row for
   all of it — the vendor cannot hold `instructorRecordingConsent`, `videoRoomName`,
   `recordingTransferStatus`, or the workspace link. Replace deletes
   `calendar-slot-picker.tsx` (196), `book-session-form.tsx` (255),
   `book-with-google.tsx` (256), `availability-settings-form.tsx` (328), and the
   freebusy route (276): ~1,300 lines of UI and slot math. It adds a webhook-first
   write path and perpetual reconciliation. The trade is a picker for a distributed
   systems problem.
4. **Money authority.** A vendor booking limit counts *bookings created*. Convex counts
   *sessions completed*, with D6 rollover, refunds, grace periods, admin adjustments,
   and T-1/T-0 renewal reminders. Book 4 and cancel 3 — whether the vendor limit returns
   the 3 is undocumented and becomes a spike question. Keeping them aligned means writing
   to the vendor on every money event, and making the vendor the arbiter when they
   disagree. That is backwards for a codebase that just closed a money-correctness arc.
5. **Funnel and availability.** Under replace the booking step hops to the vendor's
   surface (a custom domain can mask the host, not the failure modes). A vendor outage
   means students cannot book at all. Under integrate `/calendar` still renders, sessions
   still work, and only availability freshness degrades — with a kill switch back to the
   Google path.

**Embed (the tempting middle path) is worse than both.** It keeps our chrome but
inherits vendor-first writes, UI-level gating, an iframe we cannot style, accessibility-
audit, or observe from `reportError`, and it discards the student-local-hours filtering
in `lib/timezone.ts` that the platform applies today. It is replace with extra steps.

**Where replace is genuinely correct:** any compartment with no entitlement to protect.
The free-mentorship / intro-call funnel has no pack and no balance, so vendor-first
booking has no downside there — and it is a cheap way to test the vendor's UX with real
traffic before committing the gated path. This is a recommendation, not a plan.

### 3.6 Falsifiers — what would flip the recommendation to replace

1. **Packs stop being the entitlement model** (per-session or per-month billing). No
   ledger to protect, so vendor-first booking is fine.
2. **Booking stops being workspace-scoped** — generic 1:1 calls, not a persistent
   relationship with chat, notes, videos, and recordings. The session row would no longer
   need to carry recording, video, and workspace state.
3. **The vendor offers a transactional contract** — guaranteed delivery, idempotency
   keys, read-after-write consistency. It does not; webhooks are best-effort HTTP POST.
4. **T3 shows no usable correlation id and no custom field code.** Integrate is then
   dead, and the honest options are native (C) or a vendor-first funnel confined to
   unentitled compartments.

### 3.7 What we gain, and what we do not

Ranked by value. Benefit 3 is the one that was not visible until the code was read.

| # | Benefit | Today | Under B2 |
| --- | --- | --- | --- |
| 1 | Apple/iCloud calendars | Not supported; v1 explicitly refuses to build CalDAV | Vendor handles app-specific password + polling |
| 2 | Multiple providers per instructor | Google only (`googleAvailabilityCalendarIds`) | Google + Outlook + iCloud, concurrently |
| 3 | Every session gets an invite | `BookSessionForm` → `api.sessions.createSession` creates **no** calendar event; only the parallel `bookings` path writes Google | Every `sessions` row projects to the instructor calendar with a student invite |
| 4 | Reschedule updates the calendar | `rescheduleSession` patches Convex only → silent drift | `PATCH /bookings/{id}` moves the event for both parties |
| 5 | Booking without a connected calendar | Both paths return `409 GOOGLE_CALENDAR_NOT_CONNECTED`; a new instructor is unbookable | Slots from pushed hours; calendar becomes optional (v1 Principle #2 finally true) — depends on T10 |
| 6 | Google credential custody | Encrypted refresh tokens in Convex, freebusy calls, 502 mapping, orphan-event rollback, 202 reconciliation | None of it |
| 7 | Google OAuth compliance surface | Our Cloud project, restricted-scope verification, token rotation | None of it |
| 8 | Cost at scale | $0, custom code | $0, unlimited seats |

**Retired surface (approximate, at P6):** six `/api/bookings/*` routes (1,004 lines),
`lib/google.ts` (72), `lib/google-credentials.ts` (30), `lib/crypto.ts` (38 — one export,
Google-only consumers), `use-google-calendar.ts` (126), `book-with-google.tsx` (256 at
P5), and the two availability routes (276 + 273) shrink to a vendor read plus a Convex
filter rather than disappearing.

**Sequencing benefit:** P1/P2 delivers benefits 3–7 with **no student-visible change**, so
calendar sync starts working before any booking surface moves. Benefits 1–2 reach
students at P3.

**Not benefits — do not claim them:** cost savings (the status quo is also $0; the gain is
no *new* cost at scale), the vendor's reminders/packages/payments/spam/OTP (deliberately
unused), or less code overall (~1,300 lines of booking and availability UI stay on our
side under B2 — that is the price of control).



---

## 4. Deliverable 2 — Data, identity, and sync model

### 4.1 Ownership matrix

| Fact | Authoritative | Mirrored to | Direction |
| --- | --- | --- | --- |
| Who is an instructor | Convex `instructors` | NeetoCal team member | Convex → vendor |
| Instructor weekly hours / blocked dates / buffers / lead / advance | **Convex** (`workingHours`, `blockedDateRanges`, `bufferMinutesBetweenSessions`, `minBookingLeadMinutes`, `maxBookingAdvanceDays`, `timeZone`) | NeetoCal availability + link settings | Convex → vendor |
| Personal calendar busy time | Instructor's Google/Outlook/iCloud | NeetoCal (read only) | vendor ← provider |
| Which slots are offered | NeetoCal slots API **intersected with** Convex rules | — | vendor → Convex → UI |
| Pack balance, pack status, seat state | **Convex** `sessionPacks` / `seatReservations` | — | never leaves Convex |
| Workspace membership, archive/end state | **Convex** `workspaces` | — | never leaves Convex |
| Booking existence, time, status | **Convex** `sessions` | NeetoCal booking (`neetoBookingSid`) | Convex → vendor |
| Booking changes made in NeetoCal UI | NeetoCal (origin) | Convex `sessions` (via signed webhook) | vendor → Convex, **mapped only** |
| Daily room | Convex + Daily API, lazily on join | — | never delegated |
| Recording, notes, consent, completion | **Convex** | — | never delegated |
| Email reminders | Convex + Trigger.dev + Resend | NeetoCal emails **off** | Convex only |

The rule that makes this coherent: **a NeetoCal booking is a projection of a Convex
session. NeetoCal never creates a session.** A vendor booking with no matching
`sessionId` is quarantined, not imported (see §4.4).

### 4.2 Schema changes (all additive and optional)

```ts
// convex/schema.ts — instructors
neetoTeamMemberId: v.optional(v.string()),
neetoMeetingSid: v.optional(v.string()),      // the instructor's 1:1 scheduling link
neetoCalendarSyncState: v.optional(v.union(
  v.literal("pending"), v.literal("synced"), v.literal("failed"), v.literal("disconnected")
)),
neetoCalendarSyncError: v.optional(v.string()),
neetoCalendarSyncedAt: v.optional(v.number()),

// convex/schema.ts — sessions
neetoBookingSid: v.optional(v.string()),       // vendor identifier, used for PATCH/PATCH-cancel
neetoBookingCreatedAt: v.optional(v.number()),
calendarSyncStatus: v.optional(v.union(
  v.literal("pending"),   // session exists, vendor call not yet attempted/landed
  v.literal("synced"),
  v.literal("failed"),    // session is valid; vendor projection is not
  v.literal("skipped")    // ad-hoc / historical / instructor opted out
)),
calendarSyncError: v.optional(v.string()),
calendarSyncAttempts: v.optional(v.number()),
```

Indexes: `sessions.by_neetoBookingSid` (webhook lookup);
`instructors.by_neetoTeamMemberId` (webhook → instructor). `instructors` and
`sessions` are both under the ~50k-row threshold that triggers a staged index in
`convex/schema.ts` comments, but confirm counts before deploying (see §5.1).

**No new table.** A `neetoWebhookEvents` dedupe table is only justified if the vendor
payload has no stable event id — if so, add it then, with a TTL cleanup.

Widen → migrate → narrow:

1. Widen: add the optional fields, deploy. Zero behaviour change.
2. Migrate: backfill instructor provisioning + push availability (§6.3).
3. Narrow: **do not** remove `googleRefreshToken` / `googleCalendarId` /
   `googleAvailabilityCalendarIds` / `bookings` until the Google path has been off
   for a full pack cycle. `bookings` and its rows stay readable forever as history.

### 4.3 Identity mapping

| Entity | Platform handle | Vendor handle | How it is resolved | Never use |
| --- | --- | --- | --- | --- |
| Instructor | `instructors._id`, `instructors.userId` (Clerk subject) | `team_member.id`, `host_email` | Match on `instructors.email` at provision time; store `neetoTeamMemberId`. Provisioning fails loudly if `email` is missing. | Clerk id as a vendor identity |
| Instructor's link | `instructors.neetoMeetingSid` | `meeting.sid` | Created once per instructor from a template; stored. | Slug guessing |
| Student | `sessions.studentId` (Clerk subject) + `users.email` | `booking.email` | `booking.email` is **only** used for the invite. Authorization never reads it. | Trusting a form-supplied email |
| Session ↔ booking | `sessions._id` | `booking.sid` | Correlation id written at create (`metadata`/`form_responses`), stored as `neetoBookingSid`. | (instructor, email, start) as a primary key |

**Data prerequisite:** every active instructor needs a non-empty `instructors.email`.
Query before P1: `instructors` where `deletedAt == null && isActive != false` and
`email` is undefined. Those rows cannot be provisioned and must be fixed by an
operator first.

### 4.4 Sync flows

**F1. Read slots (student, on page load)**

Two consumers, two rules — they must not be collapsed into one route behaviour:

| Consumer | Auth | Pack gate | Returns |
| --- | --- | --- | --- |
| Checkout / instructor-page preview (`apps/platform/components/checkout/availability-preview.tsx`) | none | **no** — the student has not bought yet | next 3 slots, 14-day window |
| In-app booking (`/calendar`) | Clerk | **yes** — no pack, no slots | 7/14-day window |

```
GET /api/instructors/:id/availability?start&end[&preview=true]
  → (booking path only) Convex: pack + workspace eligibility for the CALLER → no slots if ineligible
  → Convex: workingHours / blocked dates / lead time / advance window / existing sessions → candidate windows
  → NeetoCal: GET /meetings/{sid}/slots?time_zone=…&year=…&month=…   (cached 60 s per instructor+month+tz)
  → intersect → slots
```

Convex stays the gate on *eligibility*; NeetoCal supplies *external busy time*. Cache
the vendor response and rate-limit the unauthenticated preview: it is public today, and
an uncached fan-out would burn vendor quota (R9).

**F2. Book (student, the critical path)**

```
1. Convex mutation `createSession`  (unchanged validation: pack, workspace, archive, consent)
      → session row, status "scheduled", calendarSyncStatus: "pending"
2. Server: POST /bookings  { meeting_slug, name, email, time_zone,
                             slot_date, slot_start_time, form_responses: { session_ref } }
      → on 201: patch `neetoBookingSid` + calendarSyncStatus "synced"
      → on 409/422 (slot taken): soft-delete the session, return 409 "Slot no longer available"
      → on 5xx/timeout: leave the session, calendarSyncStatus "failed", enqueue retry,
                        return success (the platform booking stands; the invite lags)
3. Trigger the existing booking-notification / reminder path
```

Two decisions embedded here, stated so they are reviewable:

- **No `override_availability` on student bookings.** NeetoCal becomes the final
  conflict arbiter, which is a free race guard we do not have today (`sessions` has
  no uniqueness on `(instructorId, scheduledAt)`). A vendor rejection rolls the
  session back, mirroring today's pending/confirm/rollback dance.
- **`override_availability: true` is used only** for the backfill (§6.3) and for
  instructor-initiated manual scheduling, where Convex has already validated and the
  whole point is to force the event into the calendar.

**F3. Reschedule**

```
Convex `rescheduleSession` (instructor-only, unchanged) → PATCH /bookings/{sid}
  { slot_date, slot_start_time, time_zone, reschedule_reason }
  → success: v=2, starts_at confirmed equal; failure: calendarSyncStatus "failed" + retry
```
On failure the platform time wins and the vendor is stale — the UI must not claim the
instructor's calendar was updated. Today the platform already silently does nothing
to Google on reschedule; this is strictly better, but only if the UI copy is honest.

**F4. Cancel**

```
Convex `cancelSession` → PATCH /bookings/{sid} { status: "cancelled", cancel_reason }
```
Best-effort, non-blocking (matches the current best-effort Google delete).

**F5. Inbound webhook (changes made in NeetoCal — the reason to buy the vendor)**

```
POST /api/webhooks/neetocal
  1. verify `x-neeto-webhook-signature` = HMAC(secret, RAW body)   ← raw body, not parsed JSON
  2. read correlation id from metadata/form_responses → sessions.by_neetoBookingSid
  3. booking_confirmed   → if session already "scheduled": no-op (we wrote it)
                           if unknown sid: QUARANTINE (log + admin queue), do not create a session
     booking_rescheduled → update `scheduledAt`; ignore if the session is completed/canceled
     booking_cancelled   → set `canceledAt` + `cancelReason`; do not decrement the pack
                              (packs deplete on completion, per `completeSession`)
     booking_rejected / requested → treat as no-op for 1:1 links (approval is off)
  4. last-write-wins on `updated_at`; dedupe on (event, sid, starts_at, status)
```

A quarantine path is not optional. Instructors can share their NeetoCal link (or it
leaks), and the system must not turn an unknown public booking into a free session.

**F6. Availability push (Convex → NeetoCal)**

Triggered on: instructor availability save, link provisioning, nightly reconcile.

| Convex field | NeetoCal target |
| --- | --- |
| `timeZone` | team member time zone |
| `workingHours` (`{0..6: [{start,end}]}`) | availability weekly intervals |
| `blockedDateRanges` | date overrides that block those days |
| `bufferMinutesBetweenSessions` | link buffer time |
| `minBookingLeadMinutes` | link lead time |
| `maxBookingAdvanceDays` | link date range |
| `neetoCalendarSyncState` | local result of the push |

Nightly reconcile compares Convex ↔ vendor and repushes on mismatch, then alerts. A
drift that only *adds* vendor availability is harmless (Convex rejects on book); a
drift that *removes* it is a support ticket, so alert on both.

### 4.5 Failure modes

| Failure | Effect | Handled by |
| --- | --- | --- |
| NeetoCal API down at book time | Session exists, no calendar event | Mark `calendarSyncStatus: "failed"`, retry job, admin retry affordance. Platform booking must not fail on vendor health (plan §3.2 principle). |
| NeetoCal returns slot-taken | Duplicate prevented | Compensating soft-delete + 409 |
| Webhook lost | Vendor and platform diverge | Nightly reconcile via `GET /bookings` for the window |
| Webhook forged | n/a | HMAC over raw body; reject 401 |
| Unknown vendor booking (public link) | Not a session | Quarantine queue |
| Instructor disconnects iCloud | Vendor shows free, platform books into a busy slot | Instructor-facing banner ("reconnect your calendar"), `neetoCalendarSyncState: "disconnected"` |
| Availability push drifts | Missing or extra slots | Nightly reconcile + alert |
| Vendor outage > 1 h | Booking surface degrades | Kill switch (§6.4) falls back to current Google path until cutover completes |
| Two students, same slot, same second | Double book | Vendor rejection on non-override create (F2) |

### 4.6 Timezones

- Sessions store UTC millis (`scheduledAt`). Unchanged.
- Vendor needs `slot_date` (`YYYY-MM-DD`) + `slot_start_time` (`HH:MM AM/PM`) +
  `time_zone`. Convert with the existing `apps/platform/lib/timezone.ts`
  (`getLocalDateTime`, `localDateTimeToUtcMillis`, `addDays`) — do **not** write a
  second converter.
- Round-trip test required for: DST spring-forward gap (reject, as the series route
  already does), fall-back ambiguity (pick explicitly, log), and a half-hour-offset
  zone (Asia/Kolkata) because the vendor docs use it as the example.
- Slot display stays in the student's detected zone with a visible toggle, per the
  existing `useInstructorAvailabilityPreview` behaviour. No vendor timezone
  detection reaches the student (they never see the vendor).

### 4.7 Reminders, notifications, and the workspace link

- **Disable NeetoCal client emails and reminders per link.** The platform's emails
  are the ones that carry the workspace URL, and two senders is a known vendor
  footgun. Verify this is fully suppressible (§6.3 T5).
- Keep `send-session-reminders` and `session-change-notifications` as-is. They read
  Convex rows and are unaffected.
- **Video:** leave NeetoCal's Daily integration **off**. Our room is created lazily
  at join (`POST /api/video/rooms`) and must stay that way so `videoRoomName`,
  recordings, consent, and the B2 transfer pipeline are unchanged. A vendor-generated
  Daily room would be a second, unmanaged room.
- **Calendar invite body:** if NeetoCal sends the invite, it must not contain a
  vendor video link. Preferred: set the meeting place to a custom location whose text
  is the stable workspace/calendar URL, and verify per-booking detail substitution
  (§6.3 T4). Fallback: disable vendor invites and rely on our own email + the
  workspace plan's `.ics` export (which remains worth building regardless).

### 4.8 Vendor reliance tiers

Not every NeetoCal capability should be trusted the same way. Three tiers, and anything
not listed falls into tier 3 by default.

**Tier 1 — rely on.** Calendar credential custody (Google OAuth, Outlook, iCloud
app-specific password), event write, and invite delivery. This is the purchase: it is
the hardest part to replicate and the pain being removed. Also rely on multi-calendar
busy-time computation and the availability write API, because both have safe failure
directions — extra slots are rejected by Convex on book, and a missed push can only hide
real availability.

**Tier 2 — use, but always with a fallback and never as the only writer.**

| Capability | Fallback if it misbehaves |
| --- | --- |
| Slots API for the picker | Allowlist revert to the Google freebusy path (kill switch until P6) |
| Booking create/update as a projection | `calendarSyncStatus: "failed"` is a valid, supported state; retry job + admin retry |
| Webhooks | Nightly reconcile via `GET /bookings`; webhooks are reconciliation-only, never the creation path |
| Availability push | Nightly reconcile + alert on both drift directions |
| Calendar invite body | Disable vendor invites; our own email/`.ics` carries the workspace link |

**Tier 3 — do not build on.** Each of these looks useful and each creates a second
source of truth, a money-authority conflict, or a pipeline we cannot observe:

- **Packages, payments, refunds, contracts, tips.** Second entitlement ledger with
  incompatible semantics (booking count vs completion decrement, no rollover, no grace).
  Payments are out of scope; enabling any of this is a regression.
- **Booking limits as the pack gate.** Counts bookings, not completions; cannot express
  rollover, refunds, or grace; makes a vendor the arbiter of a money question.
- **NeetoCal's Daily.co integration.** Our recording, per-party consent, retention, and
  B2 transfer pipeline is keyed to `videoRoomNameForSession`. A vendor room is unmanaged
  and breaks all four.
- **NeetoCal reminders as the primary channel.** Ours carry the workspace link; the
  vendor's own help docs acknowledge duplicate-email risk when both run.
- **The vendor booking page as the student surface.** Funnel, brand, accessibility gates,
  and `reportError` observability all live on our side.
- **JWT SSO for hosts.** Requires Clerk-adjacent work, which constraint 3 forbids.
- **Webhook payload completeness as a design assumption.** Until T3 captures a real
  payload, treat the correlation id as unproven.

Deliberately unused and worth naming as *not* a loss: OTP verification, spam detection,
routing forms, round-robin, multi-host, group meetings, and the booking-form builder.
Our booking is authenticated and 1:1 with a known instructor, so those solve problems
this product does not have. Group meetings become relevant only if a platform seat model
for cohorts ever lands.


---

## 5. Deliverable 3 — Migration and rollback

### 5.1 Preconditions (must be true before P1 writes anything)

1. ~~Decision recorded (§6.2 Q1), B2 confirmed.~~ **Done 2026-12-07** — see §6.2.
2. Spike passed all six kill criteria (§3.4).
3. Every active instructor has an `instructors.email`.
4. A NeetoCal workspace exists, owned by the operator, with **payments and packages
   disabled** and branding removal decided ($0 vs $420/yr).
5. `NEETOCAL_API_KEY`, `NEETOCAL_WEBHOOK_SECRET`, `NEETOCAL_WORKSPACE_SUBDOMAIN`
   added to Vercel (platform), Convex env, and Trigger.dev **using placeholders in
   docs** — never a real value in a PR, transcript, or plan.
6. Row-count baseline captured for `sessions`, `instructors`, `bookings`, and
   `sessionPacks` before P1 runs, so rollback can be verified as a no-op.

### 5.2 Phases and PR boundaries

Each phase is independently shippable and independently revertible. Booking code
stays frozen until P2 merges; P0 and P1 touch nothing under the freeze list.

| Phase | PR | Changes | Flag | Reversible by |
| --- | --- | --- | --- | --- |
| **P0** Spike | none (throwaway script) | Vendor account, one instructor, one Google + one iCloud calendar, capture everything in §6.3 | n/a | Delete the vendor workspace |
| **P1** Provisioning + schema widen | 1 | Schema fields (§4.2); `scripts/neetocal-provision.mjs` (add team members, create links from a template, store ids); `scripts/neetocal-availability-sync.mjs` (push hours/blocked/buffers); nightly reconcile cron | `NEETOCAL_SYNC_ENABLED` (default **off**) | Drop the scripts, leave columns unused, remove team members |
| **P2** Booking writes (shadow) | 2 | New fields on create/reschedule/cancel; vendor call **after** the Convex write; **student UI unchanged** (still Google). Verify: every new session gets a vendor booking, every reschedule PATCHes, every cancel cancels | `NEETOCAL_BOOKING_WRITE` per-instructor allowlist | Set allowlist to empty — Convex rows unaffected, orphan vendor bookings cleaned by `scripts/neetocal-cleanup.mjs` |
| **P3** Segment read cutover | 3 | Availability route reads vendor slots (intersected with Convex rules) for **allowlisted instructors only**; `BookSessionForm` becomes the only student form for them; real lead-time/buffer/blocked enforcement added to Convex | same allowlist | Remove instructors from allowlist → falls back to Google path |
| **P4** Webhook + quarantine | 4 | `/api/webhooks/neetocal` with HMAC + `by_neetoBookingSid` lookup + quarantine queue + admin surface | `NEETOCAL_WEBHOOK_ENABLED` | Disable endpoint (reconcile still covers) |
| **P5** Full roster + legacy retirement | 5 | All instructors allowlisted; `BookWithGoogle` unmounted; `bookings` table frozen read-only; Google credential code path retired behind a flag | `NEETOCAL_BOOKING_ENABLED` (all) | Re-enable Google path flag; `bookings` rows are untouched |
| **P6** Narrow | 6 | Remove `BookWithGoogle`, remove Google freebusy routes, remove token decryption usage; `.ics` export shipped as the provider-neutral fallback | — | Revert the PR (no data change) |

> **Why shadow first (P2):** writing to the vendor while the student still sees the
> Google flow means every booking, reschedule, and cancel exercises the new path with
> zero customer-visible change. Compare vendor rows against Convex rows for one week
> before any student touches it.

### 5.3 Data migration: existing booked sessions

**Scope:** only `sessions` rows with `status === "scheduled"` and
`scheduledAt > now + 1 day`. Completed, canceled, `no_show`, ad-hoc, and past rows are
**not** pushed — they would pollute instructor calendars with no upside.

**Contract** (`scripts/neetocal-backfill-sessions.mjs`):

```
for each eligible session (ordered by scheduledAt asc, pages of 50):
  skip if session.neetoBookingSid already set              # idempotent
  skip if instructor has no neetoMeetingSid / email         # report, do not guess
  resolve student email from users.by_userId(studentId)      # skip + report if missing
  POST /bookings {
     meeting_slug: instructor's link slug,
     name: <student full name or "Student">,
     email: <resolved>,
     time_zone: instructor.timeZone ?? session timezone,
     slot_date / slot_start_time: derived from scheduledAt via lib/timezone,
     override_availability: true,
     form_responses: { session_ref: session._id }
  }
  on 201 → patch neetoBookingSid, calendarSyncStatus "synced"
  on 4xx → record in report, leave row alone (never delete)
  on 5xx → retry x3 with backoff, then report
write a JSON report: {pushed, skipped, failed, byReason}
```

Dry-run first (`--dry-run` prints the plan), then a single-instructor canary, then the
rest. The report is the acceptance artifact — no session row is mutated except to add
the vendor id.

### 5.4 Legacy `bookings` table

- Stop rendering `BookWithGoogle` at P5. Do not delete the table or its rows.
- Rows with `status: "confirmed"` and `startUtc > now` are surfaced read-only as
  "legacy booking" in the admin view so nothing silently disappears from an
  instructor's expectations.
- **Do not migrate `bookings` rows into `sessions`.** They have no workspace and no
  verified pack link, so importing them would fabricate relationships — exactly the
  failure mode `resolveWorkspaceForNewSession` exists to prevent.
- The duplicate pack-decrement in `convex/bookings.ts:269` disappears when the flow is
  unmounted. Until then it remains a live double-decrement hazard and should be
  recorded as a known issue (not fixed under the freeze).

### 5.5 Rollback

| Layer | Rollback | Notes |
| --- | --- | --- |
| **Code** | Set the phase flag off / remove instructors from the allowlist | No data change. P2–P4 flags are independent, so the read path can revert while writes continue. |
| **Schema** | None needed | Every field is optional and additive. Columns can stay forever. |
| **Platform data** | Nothing to undo | `sessions` is the system of record and was never modified destructively. |
| **Vendor data** | `scripts/neetocal-cleanup.mjs --before <iso>` cancels vendor bookings whose `session_ref` no longer exists or whose phase was rolled back | Idempotent; dry-run first. Does not touch Convex. |
| **Instructor calendars** | Reverting does not retract already-sent invites. Send a cancellation (`PATCH status: cancelled`) from the cleanup script so instructor calendars do not keep phantom events. | The one genuinely visible rollback cost. |
| **Auth** | No Clerk change, so nothing to roll back | |

The asymmetry to state plainly: **rolling back code is cheap, rolling back invites is
not.** That is the argument for the allowlist, the shadow phase, and the canary.

### 5.6 Staging → main promotion

**Re-verified 2026-12-07 by measurement.** An earlier revision of this section said staging
did not exist, then that it existed but was unconfirmed. Both are now settled: staging is
**live and isolated from production data**.

| Check | Result |
| --- | --- |
| Custom environment | `staging` (`env_WtL7dPveQ92aL3B6XI85urCVWymo`), type `preview`, branch matcher `equals: staging` |
| Domain | `staging.mentorships.huckleberry.art` verified and attached to that environment; serves HTTP 200 |
| Deployed commit | `85696832` — the same commit as `origin/main` at time of check |
| Convex backend | client bundle inlines **`hardy-alligator-227.convex.cloud`** |
| Production backend | `dev.mentorships.huckleberry.art` inlines **`fine-bulldog-260.convex.cloud`**; root `.env.local` references only `fine-bulldog-260` |
| Isolation | **Separate deployment, separate data.** The second Convex project exists. |

Two caveats that must not be rediscovered the hard way:

1. **`NEXT_PUBLIC_CONVEX_URL` has no staging-scoped override.** It is scoped to `preview`,
   and the `staging` environment is of type `preview`, so it inherits that value. Consequence:
   staging and **every preview branch** share `hardy-alligator-227`. Previews no longer write
   production rows — that part is solved — but this is one shared non-prod backend, not a
   per-branch sandbox. If a preview and a staging test both book, they meet in the same data.
2. **`GET /api/health` reports `"environment": "production"` on staging.** That field maps
   `process.env.NODE_ENV`, which is `production` for any built Next app
   (`apps/platform/app/api/health/route.ts:16`). It says nothing about Vercel environment.
   Do not read it as evidence that staging is production — this document's author did, once.

What that changes for this arc:

1. **P3 and later can be verified on real staging** against a **separate NeetoCal workspace**
   (vendor workspaces are free). That is a genuine pre-production surface, so the arc no
   longer needs a canary instructor as a *substitute* for staging.
2. **The allowlist keeps a narrower job:** bounding production blast radius during P2/P3
   rollout. It is no longer compensating for a missing environment.
3. **Before trusting staging, confirm a write there does not appear in production.** The
   bundle evidence says it will not; a one-write check costs minutes and closes the gap
   between "the client points at a different deployment" and "the server routes do too".
4. **Do not couple this arc to the cutover.** If they collide, the cutover wins and this waits.


---

## 6. Deliverable 4 — Risks and open questions

### 6.1 Risks

| # | Risk | Sev | Likelihood | Mitigation | Detection |
| --- | --- | --- | --- | --- | --- |
| R1 | Webhook payload cannot carry a session correlation id → ambiguous matching | **High** | Medium | Spike T3 before any build. Fallback: hidden `form_responses` field code `session_ref`; if still unavailable, **stop** (do not ship email+time matching) | Spike result |
| R2 | Vendor-side iCloud/Google sync lag makes same-day slots wrong | **High** | Medium | Measure in T2. If Google > 30 min or iCloud > 10 min, abandon B for C | T2 timings |
| R3 | Two booking stacks (`bookings` vs `sessions`) persist through the migration | **High** | High if P5 slips | P5 unmounts `BookWithGoogle`; until then the double pack-decrement in `bookings.complete` is a known live bug | Pack-balance audit; admin reports |
| R4 | Pack gating regression (student books past balance) | **High** | Low under B2 | Convex validates before the vendor is called; vendor is never the front door | Convex tests + `createSession` invariants |
| R5 | Duplicate emails (vendor + Resend) | Medium | High if P4 lands before emails are suppressed | Suppress vendor client emails per link in P1; assert in P3 acceptance | Student reports; email log diff |
| R6 | Instructor calendar shows a stale/duplicate event on reschedule | Medium | Medium | Verify `PATCH` semantics (T3); if it recreates, cancel-then-create with the same correlation id | Instructor reports; reconcile diff |
| R7 | Second login for ~14 instructors; some never connect a calendar | Medium | Medium | Onboarding runbook + per-instructor sync-state banner; B2 degrades gracefully (platform still books) | `neetoCalendarSyncState` coverage |
| R8 | Vendor lock-in / exit cost | Medium | Low | Convex owns the session; exit = drop the projection layer. No data lives only in the vendor | Design review |
| R9 | API quota / public availability route hammering the vendor | Medium | Medium | 60 s slot cache; rate limit the public route; vendor API key server-only | Vendor usage; 429 rate |
| R10 | Student email/PII now disclosed to a second processor | Medium | Certain | Add to the privacy review; verify retention + deletion path; keep notes/recordings out of the vendor | Legal review |
| R11 | Vendor feature drift (pricing, API terms, free tier) | Low | Medium | Everything critical is documented in this file; annual re-check; exit path in R8 | Quarterly review |
| R12 | Weakening Clerk-adjacent assumptions while integrating | Low | Low | No Clerk change permitted; identity mapping by email only | Review checklist |
| R13 | Migration backfill sends invites into instructor calendars for sessions already known | Low | Medium | `override_availability` + `session_ref` + dry-run + canary | Backfill report |

### 6.2 Decision-owner questions (Dee)

**Resolved 2026-12-07.** Q1 is the recorded decision that closes the evaluation. Q2, Q4,
Q5, Q7, and Q9 adopt the defaults recorded below. **Q3, Q6, and Q8 were revised on review**,
because the first-pass defaults either contradicted Q1 or contradicted each other:

| Question | Was | Why it changed |
| --- | --- | --- |
| Q6 | "hours + blocked dates are enough; sync is a bonus" | Contradicted Q1. If hours suffice, the vendor buys nothing native (C) could not deliver — sync *is* the purchase. Now: personal events must auto-block. |
| Q8 | flat ≤ 10 min | Contradicted §3.4 #3 (iCloud ≤ 10, Google ≤ 30). A flat 10 would fail T2 on Google's poll cadence alone. §3.4 is now the single source. |
| Q3 | plain "yes" | Its cost depends on T10. Passing T10 makes the second login optional; failing it makes it mandatory for every instructor. Recorded as conditional. |

**Dependencies between answers — the parts that are easy to get wrong:**

- **Q3 ⇄ T10.** An instructor with no connected calendar is bookable *only if* T10 passes
  (slots from pushed availability alone). So Q3's "optional" reading is conditional, and
  T10 failing promotes the second login from nice-to-have to a hard onboarding requirement.
- **Q6 ⇄ Q1.** Auto-blocking is what justifies B2 over C. If instructors later decide
  hours are sufficient, revert Q1 to C rather than paying a vendor for a decorative sync.
- **Q8 → §3.4.** The lag thresholds live in §3.4 #3, not here. Do not restate them as a
  single number anywhere else.
- **Q5 is not answered and must not be guessed.** `convex/schema.ts` has only
  `googleCalendarId` / `googleRefreshToken` / `googleAvailabilityCalendarIds`, so the
  platform cannot observe Outlook or iCloud usage by construction. Collect it by asking
  instructors during P1 provisioning; it changes onboarding effort, not architecture.

Q2, Q4, Q7, and Q9 remain **provisional** — any of them can be overturned before P1
without reopening the B2-vs-A-vs-C question.

| # | Question | Default if unanswered | **Answer (2026-12-07)** | Blocking |
| --- | --- | --- | --- | --- |
| Q1 | **Replace (A) or integrate (B2)?** Recommendation: B2. | B2 | **B2 — integrate. DECIDED; this document's status.** | P1 |
| Q2 | Do instructors keep editing availability in our UI (B2), or move to NeetoCal (B1)? | B2 | B2 — one editor, one rule set; B1 stays a post-launch option (§3.3). | P1 |
| Q3 | Is a second login for instructors acceptable, in exchange for iCloud/Outlook sync? | Yes | **Yes, but conditionally — see the dependency notes above.** If T10 passes, the login is *optional* (pushed hours alone make an instructor bookable; a non-adopter only loses auto-blocking). If T10 fails, it is **mandatory for every instructor** or they are unbookable. | P1 |
| Q4 | Branding: keep NeetoCal's logo ($0) or remove it ($420/yr)? Students never see it under B2, so this only matters for the instructor-facing app. | $0 | $0 — keep the logo; revisit only if instructors complain. | P1 |
| Q5 | Which calendar provider dominates the roster today? (Changes onboarding effort, not architecture.) | Unknown — measure during P1 | **Open** — no number exists yet. Count providers during P1 provisioning and record it here. | P1 (soft) |
| Q6 | Must personal events auto-block slots, or are weekly hours + blocked dates enough? | Weekly hours + blocked dates; calendar sync as a bonus | **Personal events MUST auto-block. That is the purchase.** Weekly hours + blocked dates are the base layer the vendor refines, not a substitute for sync. If hours alone were acceptable, Q1 would be C (native), which delivers the same thing for $0. | P1 |
| Q7 | Should the platform still ship provider-neutral `.ics` export after NeetoCal is in place (vendor independence), or is the vendor invite enough? | Ship it — it is the exit path | Ship the `.ics` export at P6; it is the vendor exit path (R8). | P6 |
| Q8 | What is the acceptable lag before an instructor's just-added personal event stops being bookable? | ≤ 10 min | **Per provider, per §3.4 #3 — that table is the single source: iCloud ≤ 10 min, Google ≤ 30 min.** A flat 10 min would fail T2 on Google's polling alone, which we do not control, and flip Q1 to C over a vendor detail. T2 must produce numbers for both directions. | P0 (kill criterion) |
| Q9 | Do we migrate *future* sessions only, or also let instructors see the last N completed sessions in NeetoCal? | Future only | Future only (§5.3) — completed and past rows are not pushed. | P5 |

Consequences of Q1 = B2 that are now fixed rather than open:

- **Availability authority is Convex** (§3.3 B2): the `/instructor/availability` UI stays,
  the vendor's editor is read-only for staff, and the push is Convex → vendor.
- **Booking authority is Convex** (§4.4 F2): `createSession` remains the front door and
  writes first; the vendor call is a projection that can fail without failing the booking.
- **Connected-calendar auto-blocking is in scope, not a later refinement** (Q6). T1 and T2
  are therefore load-bearing tests, not nice-to-haves: an instructor whose personal events
  do not block is the failure this arc exists to fix.
- **Nothing under the §0 constraint-1 freeze list moves until P2**, and P2 changes
  behaviour only behind `NEETOCAL_BOOKING_WRITE`.
- **NeetoCal Packages, payments, contracts, tips, and its Daily.co integration stay off**
  (§4.8 tier 3) — the decision does not authorise any of them.


### 6.3 Spike plan (amends the 2026-11-12 test plan)

| # | Test | Pass condition |
| --- | --- | --- |
| T1 | Provision one instructor (team member + link from template). Connect one Google and one iCloud calendar. | Both block slots; `GET /slots` reflects both. |
| T2 | Sync lag: add a personal event on each provider, time until the slot disappears. Then remove it and time until the slot returns. | Google ≤ 30 min, iCloud ≤ 10 min for both directions. Record exact numbers. |
| T3 | Create / reschedule / cancel one booking **via API**; capture all three webhook payloads. | Payloads carry a correlation id we can write (`metadata` or a `form_responses` field code). `PATCH` reschedule updates the existing event (no duplicate). Cancel produces `booking_cancelled`. |
| T4 | Inspect the calendar invite the instructor and student receive. | Body can carry a platform URL, or vendor invites can be disabled cleanly. No vendor video link. |
| T5 | Disable client emails + reminders, book, wait. | Zero vendor-originated emails to the student. |
| T6 | Leave the Daily.co integration off; book. | Booking succeeds with no vendor room; our Daily room path is unaffected. |
| T7 | Push availability via API: weekly hours, one blocked date range, buffer, lead time, advance window. Then read `/slots` and `/slots/unavailable`. | Vendor offers exactly the pushed hours; the blocked date is explained by `/slots/unavailable`. |
| T8 | Book a slot that our admin manually overrides; confirm `already_overridden` behaves. | Override path usable for the backfill without letting students double-book. |
| T9 | Timezone round-trip across DST spring-forward and a half-hour zone. | Matches `lib/timezone.ts`; no off-by-one-hour events. |
| T10 | Connect **no** calendar at all; push weekly hours via API; read `/slots`. | Slots are offered from the pushed availability alone. If not, a new instructor stays unbookable until they connect a provider, and benefit 5 in §3.7 is false. |

Record T1–T10 in this document's Progress Log before any PR.

### 6.4 Kill switches (must exist before P3)

| Switch | Scope | Effect |
| --- | --- | --- |
| `NEETOCAL_SYNC_ENABLED` | Availability push | Stops all writes to the vendor |
| `NEETOCAL_BOOKING_WRITE` | Comma-separated instructor ids | Restricts which instructors get vendor projections |
| `NEETOCAL_BOOKING_READ` | Same | Restricts whose slots come from the vendor |
| `NEETOCAL_BOOKING_ENABLED` | Global | Reverts the student surface to the Google path |
| `NEETOCAL_WEBHOOK_ENABLED` | Inbound | Ignores inbound events; reconcile job covers drift |

Each switch is read server-side only, default off, and documented in `.env.example` with
placeholders.

### 6.5 Out of scope, restated

Payments/refunds, NeetoCal Packages, NeetoCal Contracts, cohort/group sessions (no
platform seat model exists yet — `grep -ri cohort` finds only a test fixture),
cross-instructor availability search, waitlists, paid rescheduling, Apple CalDAV
built by us, and any Clerk change.

---

## 7. Progress log

| Date | Phase | Update | Evidence |
| --- | --- | --- | --- |
| 2026-12-07 | Evaluation | Current booking implementation read end-to-end; two-stack finding (`sessions` vs `bookings`) documented; vendor API surface verified against published docs; recommendation B2 drafted. No code changed. | This document |
| 2026-12-07 | Evaluation | Discovered `bufferMinutesBetweenSessions`, `minBookingLeadMinutes`, `maxBookingAdvanceDays`, `blockedDateRanges` are stored and editable but enforced by neither booking path. | `GET /api/instructors/[id]/availability` has no reads of those fields |
| 2026-12-07 | Evaluation | Discovered both booking paths 409 without a Google refresh token, contradicting the v1 spec's "no external calendar required" principle. | `api/bookings/route.ts:140`, `availability/route.ts:182` |
| 2026-12-07 | **Decision** | **Q1 answered: B2 — integrate, Convex authoritative for availability and booking, NeetoCal as the availability + external-calendar projection. Q2–Q9 recorded with their defaults as provisional answers.** The freeze in §0 constraint 1 is unchanged and now runs until P2; P1 stays gated on the P0 spike. | §6.2, §3.2, §3.4 |
| 2026-12-07 | Re-verification | Claims re-checked against `HEAD` `12e2a3cf` (the commit this doc was written against) and against `origin/main`, which is 102 commits ahead. `createSession` moved 589 → 590 on `origin/main`; `createPending` is still 22. The four unenforced availability rules are still unenforced on `origin/main` — defect 1.3 is live, not stale. No `NEETOCAL_*` code, script, or env var exists in the tree. | `git show origin/main:convex/sessions.ts`, `git show origin/main:convex/bookings.ts`, `git grep -n "blockedDateRanges\|minBookingLeadMinutes" origin/main` |
| 2026-12-07 | Correction | §5.6 rewritten **again, by measurement**, superseding the row above. Staging is live and isolated: the `staging` custom environment is bound to branch `staging` with a verified domain, it serves commit `85696832`, and its client bundle inlines `hardy-alligator-227.convex.cloud` against production's `fine-bulldog-260.convex.cloud`. Two traps recorded: `NEXT_PUBLIC_CONVEX_URL` has no staging override (staging inherits the `preview` scope, so all preview branches share `hardy-alligator-227`), and `/api/health` reports `environment: "production"` on staging because it maps `NODE_ENV`. | `list_project_custom_environments` / `filter_project_envs` (Vercel); client bundles of `staging.` and `dev.`; `.env.local` deployment-name count |
| 2026-12-07 | Q2–Q9 review | Q3, Q6, Q8 revised because their first-pass defaults contradicted Q1 or §3.4. **Q6 flipped**: personal-event auto-blocking is the purchase, not a bonus — otherwise Q1 would be C. **Q8** now defers to §3.4 #3's per-provider thresholds (iCloud ≤ 10, Google ≤ 30) instead of a flat 10. **Q3** recorded as conditional on T10: optional if slots work without a calendar, mandatory otherwise. Q5 left open — unobservable from the schema by construction. | This document §6.2 |

**Next action:** P0 spike, T1–T10 (§6.3). Three tests can invalidate this decision, in
descending order of blast radius:

- **T3** — no correlation id and no custom `form_responses` field code. B2 is dead (§3.6 #4);
  the honest options are native (C) or vendor-first booking in an unentitled compartment.
- **T2** — sync lag outside §3.4 #3 (iCloud ≤ 10 min, Google ≤ 30 min). Q6 makes auto-blocking
  the purchase, so stale sync is not a degraded mode, it is a failed premise; C becomes correct.
- **T10** — no slots without a connected calendar. Not fatal, but it promotes Q3's second
  login from optional to mandatory for every instructor.

Record every measurement in this log before the first P1 PR.

---

## 8. Non-booking items still on the radar

Carried from the previous session; not touched here.

- **HUC-188** — expired-pack refund human check.
- **HUC-196** — refund receipt re-check after the idempotency fix.
- **HUC-197** — T2/T3 watch.
- **HUC-199** — deduplicate/scope the onboarding banner (open code follow-up).
- Domain cutover + digest enablement + optional Clerk `users` backfill
  (`docs/runbooks/environment-cutover.md`).
- PR **#1156** (`fix/huc-54-cron-cursor`, another session) is superseded by #1162 —
  recommend that session close it rather than merge.

## 9. Appendix — verified file references

| Purpose | Path |
| --- | --- |
| Student calendar page (renders both stacks) | `apps/platform/app/calendar/page.tsx` |
| Student form, `sessions` stack | `apps/platform/components/calendar/book-session-form.tsx` |
| Student form, `bookings` stack | `apps/platform/components/calendar/book-with-google.tsx` |
| Slot-picker UI | `apps/platform/components/calendar/calendar-slot-picker.tsx` |
| Instructor availability UI | `apps/platform/app/instructor/availability/page.tsx`, `apps/platform/components/instructor/availability-settings-form.tsx` |
| Availability preview hook | `apps/platform/lib/queries/use-availability.ts` |
| Google calendar hooks | `apps/platform/lib/queries/use-google-calendar.ts` |
| Availability API (public, Google freebusy) | `apps/platform/app/api/instructors/[instructorId]/availability/route.ts` |
| Booking API (Google-first) | `apps/platform/app/api/bookings/route.ts`, `.../series/route.ts`, `.../[id]/route.ts` |
| Session create/complete/reschedule/cancel | `convex/sessions.ts` (589, 700, 780, 819) |
| Bookings store | `convex/bookings.ts` |
| Workspace resolution for new sessions | `convex/lib/sessionWorkspace.ts` |
| Schema | `convex/schema.ts` (`instructors:39`, `sessions:87`, `sessionPacks:264`, `bookings:341`, `workspaces:398`) |
| Daily room provisioning (lazy) | `apps/platform/app/api/video/rooms/route.ts` |
| Reminder fan-out | `src/trigger/session-change-notifications.ts`, `convex/http.ts:3882` |
| Existing webhook patterns | `apps/platform/app/api/webhooks/{stripe,paypal,daily}`, `apps/edge-functions/src/routes/webhooks/*` |
| Timezone helpers (reuse these) | `apps/platform/lib/timezone.ts` |
| Staging reality | `docs/runbooks/environment-cutover.md`, `.github/workflows/deploy-on-main.yml`, `convex-deploy.yml` |
| Workspace scheduling plan (unbuilt) | `docs/plans/workspace-session-scheduling-calendar-export.md` |
