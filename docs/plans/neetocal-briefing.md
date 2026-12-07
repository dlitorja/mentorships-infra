# NeetoCal Booking Evaluation — Session Briefing

**Purpose:** hand a fresh OpenCode session (running on a Fly.io Sprite or elsewhere) enough
context to continue this work without the originating conversation.

**Status:** evaluation complete, **decision recorded: B2 (integrate)** on 2026-12-07.
**No booking code has been changed.** The freeze holds until P2; the next step is the P0
spike, not a build. Two artifacts exist:

| File | Role |
| --- | --- |
| `docs/plans/neetocal-briefing.md` (this file) | Orientation, constraints, first actions |
| `docs/plans/2026-12-07-neetocal-booking-evaluation.md` | Full decision record — read it after this file |

Both were written against `main` at **`12e2a3cf`** on **2026-12-07**. Re-verify anything
you intend to rely on; the repo moves.

---

## 1. Read this first — the one-paragraph version

We are evaluating whether to replace our calendar/availability/booking implementation
with **NeetoCal** (a free, unlimited-seat scheduling vendor) or to **integrate** it.
The recommendation is to **integrate**: Convex stays the booking brain and NeetoCal
becomes an availability + external-calendar projection behind it. NeetoCal absorbs
Google/Outlook/iCloud calendar sync (the thing the operator most wants off his plate)
and fixes three live booking bugs as a side effect, while Convex keeps custody of
session packs, workspaces, Daily rooms, recordings, and reminders. **That is now the
recorded decision (B2, 2026-12-07)** — but it does not lift the freeze: booking code
stays untouched until P2, and the P0 spike still has to pass before P1. **Do not change
booking code to start this work.**

---

## 2. Hard constraints

These came from the operator and are not negotiable.

1. **Booking code is frozen.** Nothing under
   `apps/platform/app/calendar/`, `apps/platform/components/calendar/`,
   `apps/platform/app/api/bookings/`,
   `apps/platform/app/api/instructors/*/availability`,
   `convex/sessions.ts`, or `convex/bookings.ts` changes until the decision is recorded.
2. **`instructor` / `student` naming.** The words "mentor" and "mentee" are forbidden in
   code. NeetoCal's "host" / "client" maps to instructor / student in our code.
   "mentorships" is allowed in product copy only.
3. **Clerk is untouched.** No Clerk provider, env var, proxy, dashboard, or code change.
   No Clerk-based SSO into NeetoCal. Identity mapping uses `instructors.email` /
   `users.email`, never Clerk subjects.
4. **Convex is the source of truth** for who may book what, when, and against which
   session pack. Any design where the vendor can create a bookable session Convex does
   not own is rejected.
5. **`staging → main` promotion.** Staging is **live and isolated** as of 2026-12-07: the
   `staging` custom environment is bound to branch `staging`, `staging.mentorships.huckleberry.art`
   serves HTTP 200, and it points at a different Convex deployment than production. Caveats:
   `NEXT_PUBLIC_CONVEX_URL` has no staging-scoped override (staging inherits the `preview`
   scope, so every preview branch shares the staging backend), and `/api/health` reports
   `environment: "production"` on staging because it maps `NODE_ENV`. See eval doc §5.6.
6. **Payments and refunds are out of scope.** That includes NeetoCal's own Packages
   feature — it would become a second entitlement ledger.

**Secret handling:** this repo is public and has a hard secret-protection policy. Never
put a real API key, token, or webhook secret in a PR body, commit, Linear issue, doc, or
transcript. Use `<PLACEHOLDER>` values. The root `.env.local` is a partially redacted
template — some keys are literal `[SENSITIVE]`; do not copy it.

---

## 3. Repo orientation

pnpm monorepo. Relevant pieces:

| Area | Path | Notes |
| --- | --- | --- |
| Student-facing app | `apps/platform` | Next.js App Router. The only app that books sessions. |
| Backend | `convex/` | Convex is the database + API. `convex/_generated/ai/guidelines.md` must be read before Convex work. |
| Background jobs | `src/trigger/`, `convex/crons.ts` | Trigger.dev v4 for long jobs; Convex crons for in-deployment schedules. |
| Edge functions | `apps/edge-functions/` | Cloudflare Workers. Has webhook routes for Stripe/Daily/PayPal. |
| Emails | `packages/emails`, `src/trigger/` | Resend. Every link is built from `NEXT_PUBLIC_URL`. |

Booking lives in **two parallel stacks** — see §4.

---

## 4. What we verified about the current booking code

Read from source, not from plan docs. The central finding: **there are two independent
booking stacks, and both can decrement a session pack.**

### 4.1 Stack one — `sessions` (the real one)

| Concern | Where | Behaviour |
| --- | --- | --- |
| Create | `convex/sessions.ts:589` `createSession` | Validates pack `active`, `remainingSessions > 0`, pack↔instructor↔student match, caller is participant, `scheduled` count < remaining. Resolves a workspace and **fails if none matches**. |
| Consume | `completeSession` (~700) | Decrements the pack on completion, `depleted` at zero, seat → `grace` + 7 days, renewal reminders. |
| Reschedule | `rescheduleSession:819` | Instructor-only. Patches `scheduledAt` **only** — no calendar update. |
| Cancel | `cancelSession:780` | Instructor-only, `scheduled` only. |
| Video | `POST /api/video/rooms` | Daily room created **lazily on join**, named from `sessionId`. Booking creates no room. |
| Reminders | `src/trigger/session-change-notifications.ts` → `convex/http.ts:3882` | Trigger.dev reads Convex rows. |

### 4.2 Stack two — `bookings` (Google-first MVP, parallel)

| Concern | Where | Behaviour |
| --- | --- | --- |
| Create | `convex/bookings.ts:22` `createPending` | Idempotency by instructor+start+end. `pending` lock. **No pack validation at all.** |
| Consume | `convex/bookings.ts:229` `complete` | Looks the student up by **email** and decrements their pack — a second decrement path, reachable via `/api/bookings/[id]/complete`. |
| HTTP | `app/api/bookings/route.ts` | Freebusy → pending lock → Google event insert → confirm → rollback on failure. |

`apps/platform/app/calendar/page.tsx` renders **both** stacks on one page.

### 4.3 Three live defects this exposed

1. **The platform-native booking path creates no calendar event.** `BookSessionForm` →
   `api.sessions.createSession` inserts the row; nothing writes to Google. Only the
   parallel `bookings` path does.
2. **Reschedule silently drifts.** `rescheduleSession` patches Convex only; the Google
   event keeps the old time. (Cancel *does* delete the event, via
   `app/api/instructor/sessions/[sessionId]/route.ts:137`.)
3. **Booking requires Google.** Both paths return `409 GOOGLE_CALENDAR_NOT_CONNECTED`
   when the instructor has no refresh token — a new instructor is unbookable. The v1
   spec's "no external calendar required" is false today.

### 4.4 Availability rules that are stored but not enforced

`bufferMinutesBetweenSessions`, `minBookingLeadMinutes`, `maxBookingAdvanceDays`, and
`blockedDateRanges` are editable in `/instructor/availability` and are read by **neither**
booking path. `GET /api/instructors/[instructorId]/availability` is **public,
unauthenticated**, generates slots from Google freebusy + `workingHours`, and caps at 500
slots / 31 days. Its own comment says "Google Calendar is the source of truth."

---

## 5. What NeetoCal provides (verified from vendor docs, 2026-12-07)

**Commercials:** free plan includes unlimited scheduling links, bookings, **and users**,
API keys, webhooks, automation rules, Daily.co/Zoom/Meet/Teams/Jitsi/Whereby,
Google/Outlook/iCloud sync, group meetings, packages, round-robin. Pro is $5/user/mo or
$30/user/yr for branding removal + custom CSS. At ~14 instructors: **$0**.

**API:** `https://{subdomain}.neetocal.com/api/external/v2`, header `X-Api-Key`.
Documented endpoints we care about:

| Need | Endpoint |
| --- | --- |
| Provision instructors | `POST /team-members`, update/remove |
| Provision a link | `POST /scheduling-links` (with `template_id`), `PATCH` |
| Push availability | `POST`/`PATCH /availabilities` (+ date overrides) |
| Read slots | `GET /meetings/{meeting_sid}/slots?time_zone&year&month[&day]` |
| Explain empty days | `GET /meetings/{sid}/slots/unavailable` |
| Create booking | `POST /bookings` (`meeting_slug`, `name`, `email`, `time_zone`, `slot_date`, `slot_start_time`, `host_email`, `form_responses`, `metadata`, `override_availability`) |
| Reschedule / cancel | `PATCH /bookings/{id}` (`slot_date`/`slot_start_time`, or `status: "cancelled"`) |
| Reconcile | `GET /bookings`, `GET /bookings/{sid}` |
| Calendar choice | `GET`/`PATCH /calendar-preferences` |

**Webhooks:** `booking_confirmed`, `booking_rescheduled`, `booking_cancelled`,
`booking_requested`, `booking_rejected`. Signature = HMAC of the payload with a per-webhook
secret, sent as **`x-neeto-webhook-signature`**. Verify over the **raw body**.

**The key flag:** `override_availability: true` books a time outside the link's
availability, ignoring hours, notice, buffer, limits, conflicts. That is what makes
"Convex owns booking, vendor is a projection" possible.

**Known limitations (not fixable by us):**

- iCloud has no OAuth and no push — app-specific password + polling. Changing the Apple ID
  password revokes it → silent failure until reconnect.
- Sync lag is polling. Vendor help docs claim iCloud ~5 min, Outlook ~1 h; a ~3 h Google
  poll would make same-day change too stale. **Must be measured.**
- **Webhook payload shape is not publicly documented.** Whether `metadata` or a custom
  `form_responses` field round-trips into the payload is **unknown** and is the single
  biggest design risk.
- Hosts need their own NeetoCal account (no Clerk SSO). A second login per instructor.

---

## 6. The decision (recorded: B2), and why

Three shapes were considered:

| | **A. Replace** | **B. Integrate (recommended)** | **C. Native** |
| --- | --- | --- | --- |
| Booking UI | NeetoCal link/embed | **Ours** | Ours |
| Availability | NeetoCal | **NeetoCal, gated by Convex** | Convex + Google |
| Session row written by | webhook | **our mutation** | our mutation |
| Pack gating | vendor-enforced (counts bookings) | **Convex-enforced (counts completions)** | Convex |
| iCloud/Outlook | yes | **yes** | no (v1 excludes Apple) |
| Rollback | hard | **easy** | n/a |

**Recommendation: B2** — Convex authoritative for availability *and* booking; NeetoCal
reads pushed availability, supplies external busy time, and receives booking projections.

Why not replace, in order of weight (full argument in the eval doc §3.5):

1. **Failure ordering.** Replace commits at the vendor first: a calendar invite lands,
   then a webhook tells Convex. A dropped webhook leaves a *phantom booking* — an invite
   for a session with no workspace, no Daily room, no pack decrement. It cannot be
   un-sent. Integrate commits in Convex first, so a vendor failure is a *missing invite* —
   silent and retryable.
2. **The repo already has the counter-example.** `convex/bookings.ts` vs
   `convex/sessions.ts` is that exact failure mode, and it produced two pack-decrement
   paths. Replace recreates it outside the repo, where no migration can reach it.
3. **Replace saves less code than it looks.** The expensive surface is packs, workspaces,
   archive gating, Daily + consent + B2 transfer, reminders. Replace still needs a Convex
   session row for all of it.
4. **Money authority.** Vendor booking limits count *bookings created*; Convex counts
   *sessions completed* with rollover, refunds, grace, admin adjustments. Do not let a
   vendor arbitrate an entitlement question.
5. **Funnel.** Replace puts the booking step on the vendor's surface; a vendor outage stops
   students booking entirely.

**B1 is the escape hatch** (not the recommendation): NeetoCal authoritative for
*availability only* if instructors want to edit hours from its mobile app. Bookings stay
Convex-owned.

### 6.1 What we gain under B2

| # | Benefit | Today | Under B2 |
| --- | --- | --- | --- |
| 1 | Apple/iCloud calendars | not supported; v1 refuses to build CalDAV | vendor handles app-specific password + polling |
| 2 | Multiple providers per instructor | Google only | Google + Outlook + iCloud, concurrently |
| 3 | Every session gets an invite | `createSession` creates **no** event; only the parallel `bookings` path writes Google | every `sessions` row projects to the instructor calendar + student invite |
| 4 | Reschedule updates the calendar | patches Convex only → silent drift | `PATCH /bookings/{id}` moves the event |
| 5 | Booking without a connected calendar | both paths 409; a new instructor is unbookable | slots from pushed hours; calendar optional (depends on T10) |
| 6 | Google credential custody | refresh tokens, freebusy, 502/rollback/202 handling | gone |
| 7 | Google OAuth compliance surface | our Cloud project + restricted-scope verification | gone |
| 8 | Cost at scale | $0, custom code | $0, unlimited seats |

Retired surface at P6 (approx.): six `/api/bookings/*` routes (1,004 lines),
`lib/google.ts` (72), `lib/google-credentials.ts` (30), `lib/crypto.ts` (38, one export,
Google-only consumers), `use-google-calendar.ts` (126), `book-with-google.tsx` (256 at
P5); the two availability routes (276 + 273) shrink to a vendor read + Convex filter.

Not benefits, so do not claim them: cost savings (the status quo is also $0), the vendor's
reminders/packages/payments (deliberately unused), or less code overall (~1,300 lines of
booking/availability UI stay with us — that is the price of control).

### 6.2 Vendor reliance tiers

| Tier | Capability | Why |
| --- | --- | --- |
| **Rely on** | Google/Outlook/iCloud credential custody, event write, invite delivery | this is the purchase; hardest to replicate |
| **Rely on** | multi-calendar busy-time computation | read-only; failure shows too many slots, which Convex then rejects |
| **Rely on** | availability write API | one-directional; drift can only hide slots or expose ones Convex refuses |
| **Use with fallback** | slots API for the picker | allowlist revert to the Google path until P6 |
| **Use with fallback** | booking create/update | projection only; `calendarSyncStatus: "failed"` is supported |
| **Use with fallback** | webhooks | reconciliation only, never the creation path |
| **Do not build on** | packages, payments, refunds, contracts, tips | second entitlement + money ledger |
| **Do not build on** | booking limits as the pack gate | counts bookings, not completions; no rollover/refund/grace |
| **Do not build on** | vendor Daily.co | breaks recording/consent/retention/B2 pipeline |
| **Do not build on** | vendor reminders as primary | duplicate emails; ours carry the workspace link |
| **Do not build on** | vendor booking page as the student surface | funnel, brand, a11y, observability |
| **Do not build on** | JWT SSO for hosts | needs Clerk-adjacent work; Clerk is frozen |
| **Not yet proven** | webhook payload completeness | until T3 captures a real payload |

---

## 7. Data, identity, and sync model

### 7.1 Who owns what

| Fact | Authoritative | Mirror |
| --- | --- | --- |
| Instructor identity | Convex `instructors` | NeetoCal team member |
| Hours, blocked dates, buffers, lead, advance | **Convex** | NeetoCal availability + link settings |
| Personal calendar busy time | instructor's provider | NeetoCal (read) |
| Offered slots | NeetoCal ∩ Convex rules | — |
| Pack balance, seat state | **Convex only** | never leaves |
| Workspace membership / archive | **Convex only** | never leaves |
| Booking time + status | **Convex** | NeetoCal booking |
| Changes made in NeetoCal UI | NeetoCal | Convex, via signed webhook, **mapped only** |
| Daily room, recordings, consent, notes | **Convex** | never delegated |

The rule that keeps this honest: **a NeetoCal booking is a projection of a Convex
session. NeetoCal never creates a session.** An unmapped vendor booking is quarantined,
not imported.

### 7.2 Schema additions (all optional, additive)

```ts
// instructors
neetoTeamMemberId?, neetoMeetingSid?,
neetoCalendarSyncState? ("pending" | "synced" | "failed" | "disconnected"),
neetoCalendarSyncError?, neetoCalendarSyncedAt?

// sessions
neetoBookingSid?, neetoBookingCreatedAt?,
calendarSyncStatus? ("pending" | "synced" | "failed" | "skipped"),
calendarSyncError?, calendarSyncAttempts?
```

Indexes: `sessions.by_neetoBookingSid`, `instructors.by_neetoTeamMemberId`.
No new table. Widen → migrate → narrow; do not drop `googleRefreshToken` / `bookings`
until the Google path has been off for a full pack cycle.

### 7.3 Identity mapping

| Entity | Platform handle | Vendor handle | Resolution |
| --- | --- | --- | --- |
| Instructor | `instructors._id` / `userId` | team member id, `host_email` | match `instructors.email` at provision time; store the id |
| Link | `instructors.neetoMeetingSid` | `meeting.sid` | created once from a template, stored |
| Student | `sessions.studentId` (Clerk subject) | `booking.email` | email is **only** for the invite; authorization never reads it |
| Session ↔ booking | `sessions._id` | `booking.sid` | correlation id written at create, stored as `neetoBookingSid` |

**Precondition:** every active instructor needs a non-empty `instructors.email`. Query and
fix before provisioning.

### 7.4 Flows

- **Read slots:** caller eligibility (Convex) → candidate windows (Convex rules) →
  vendor slots (cached 60 s) → intersect. Two consumers with different rules: the
  checkout preview is unauthenticated and ungated; `/calendar` is authenticated and
  pack-gated.
- **Book:** `createSession` (unchanged validation) → `POST /bookings` **without**
  `override_availability` (vendor is the final conflict arbiter) → on 201 store
  `neetoBookingSid`; on 409/422 soft-delete the session and return 409; on 5xx leave the
  session with `calendarSyncStatus: "failed"` and retry.
- **Reschedule / cancel:** Convex mutation first, then `PATCH /bookings/{id}`.
- **Inbound webhook:** verify HMAC over raw body → look up by `neetoBookingSid` → apply
  (rescheduled/cancelled); unknown sid → **quarantine**, never create a session.
  Packs deplete on completion, so a cancellation must not decrement.
- **Availability push:** Convex → vendor on save + nightly reconcile. Safe failure
  direction: drift can only hide slots or expose ones Convex then rejects.
- **Not delegated:** Daily rooms (keep the vendor's Daily integration **off**), reminders
  (keep ours; suppress the vendor's), payments/packages.

---

## 8. Migration and rollback

Six phases, each independently revertible. Booking code stays frozen until P2.

| Phase | Change | Flag |
| --- | --- | --- |
| P0 | Vendor spike, T1–T10 | — |
| P1 | Schema widen + provisioning + availability push + nightly reconcile | `NEETOCAL_SYNC_ENABLED` (off) |
| P2 | Booking writes in **shadow** (student UI unchanged, still Google) | `NEETOCAL_BOOKING_WRITE` allowlist |
| P3 | Allowlisted instructors read vendor slots; enforce lead time/buffer/blocked dates in Convex | same allowlist |
| P4 | Signed webhook + quarantine + admin surface | `NEETOCAL_WEBHOOK_ENABLED` |
| P5 | Full roster; `BookWithGoogle` unmounted; `bookings` frozen read-only | `NEETOCAL_BOOKING_ENABLED` |
| P6 | Delete Google path; ship `.ics` export as the provider-neutral fallback | — |

**Backfill:** only `sessions` with `status === "scheduled"` and `scheduledAt > now + 1 day`.
Push with `override_availability: true` + `form_responses: { session_ref }`, idempotent on
`neetoBookingSid`, dry-run → one-instructor canary → rest. Completed/canceled/past rows
are not pushed. A JSON report is the acceptance artifact.

**Legacy `bookings`:** stop rendering it at P5; **do not** migrate its rows into
`sessions` (no workspace, no verified pack → fabricated relationships).

**Rollback:** code = flip a flag; schema = nothing to undo; platform data = nothing was
destroyed; vendor data = cleanup script cancels projections by stored id. The one
irreversible cost is **already-sent invites** — hence the allowlist, shadow phase, and
canary.

**Staging reality:** staging is live and isolated — verified 2026-12-07, different Convex
deployment from production. But `NEXT_PUBLIC_CONVEX_URL` is scoped to `preview`, and the
`staging` environment inherits it, so **every preview branch shares the staging backend**.
That is fine for this arc (no preview writes production), but it is not a per-branch
sandbox. Use a separate **vendor test workspace**; the allowlist now bounds *production*
blast radius rather than substituting for a missing environment.

---

## 9. Risks and open questions

| # | Risk | Sev |
| --- | --- | --- |
| R1 | Webhook payload cannot carry a correlation id → ambiguous matching. Fallback: custom `form_responses` field code. If neither works, **stop**. | High |
| R2 | Vendor sync lag makes same-day slots wrong. Measure; if Google > 30 min or iCloud > 10 min, abandon B for C. | High |
| R3 | Both booking stacks persist if P5 slips (live double-decrement). | High |
| R4 | Duplicate emails if vendor sends are not suppressed. | Medium |
| R5 | Reschedule duplicates the event instead of moving it. | Medium |
| R6 | Second login for ~14 instructors; some never connect. | Medium |
| R7 | Vendor feature/pricing drift; "free forever" is a promise, not a contract. | Medium |
| R8 | Public availability route hammering the vendor (429s). Cache + rate-limit. | Medium |
| R9 | Student PII disclosed to a second processor (already true for Google). | Medium |

**Operator decisions (answered 2026-12-07; full record in eval doc §6.2):**

| # | Question | Answer |
| --- | --- | --- |
| Q1 | Replace (A) or integrate (B2)? | **B2** |
| Q2 | Do instructors keep editing availability in our UI (B2) or move to NeetoCal (B1)? | B2 |
| Q3 | Is a second login acceptable in exchange for iCloud/Outlook? | yes, **conditional on T10** — optional if slots work without a calendar, mandatory if not |
| Q4 | Branding: keep the logo ($0) or remove it ($420/yr)? Students never see it under B2. | $0 |
| Q5 | Which provider dominates the roster? | **open** — unobservable from the schema; ask during P1 |
| Q6 | Must personal events auto-block, or are hours + blocked dates enough? | **must auto-block** — that is the purchase |
| Q7 | Ship `.ics` export anyway (vendor independence)? | yes — it is the exit path |
| Q8 | Acceptable lag before a personal event stops being bookable? | **per §3.4 #3**: iCloud ≤ 10 min, Google ≤ 30 min |
| Q9 | Backfill future sessions only, or also recent completed ones? | future only |

**Resolved 2026-12-07, after review.** Q1 = **B2**. **Q3, Q6 and Q8 were revised** because
their first-pass defaults contradicted each other or contradicted Q1: Q6 now requires
auto-blocking (otherwise C was the answer), Q8 defers to the per-provider thresholds in
§3.4, and Q3 is conditional on T10. Q2, Q4, Q7, Q9 are provisional and can be overturned
before P1. Q5 stays open — the schema has only Google fields, so provider usage can only be
learned by asking. Dependencies worth remembering: **Q3 ⇄ T10**, **Q6 ⇄ Q1**, **Q8 → §3.4**.

---

## 10. First actions for a new session

1. **Read** `docs/plans/2026-12-07-neetocal-booking-evaluation.md` in full, then re-verify
   the claims in §4 against the current `HEAD` (the line numbers will drift).
2. **Confirm the record is current:** `git log --oneline -5`, and check the eval doc's §7
   progress log for the 2026-12-07 decision row. If the decision is B2 there, it is still
   the decision; anything that changes it must be written back into §7.
3. **The decision is B2 (2026-12-07).** That unblocks the **spike**, not the build: booking
   code stays frozen until P2, and P1 is gated on T1–T10 passing the kill criteria. Do not
   treat "decided" as "go".
4. **Run the spike first.** T3 and T10 are the two that can invalidate the design; do not
   build P1 before they pass.
5. **If T3 fails** (no correlation id, no custom field code): stop and escalate. The
   fallback options are native (C) or vendor-first booking confined to an unentitled
   compartment (the free-mentorship / intro-call funnel).
6. **When opening PRs:** follow root `AGENTS.md` — Greptile required, CodeRabbit where
   available, `Review Gate` enforcement, secrets never in PR bodies.

---

## 11. Spike plan (run before any build)

| # | Test | Pass condition |
| --- | --- | --- |
| T1 | Provision one instructor + link. Connect one Google and one iCloud calendar. | Both block slots. |
| T2 | Sync lag, both directions, each provider. | Google ≤ 30 min, iCloud ≤ 10 min. Record numbers. |
| T3 | Create / reschedule / cancel via API; capture all three webhook payloads. | Payload carries a correlation id we can write; reschedule **moves** the event; cancel fires `booking_cancelled`. |
| T4 | Inspect the invite the instructor and student receive. | Can carry a platform URL, or vendor invites can be disabled. No vendor video link. |
| T5 | Disable client emails + reminders, book, wait. | Zero vendor emails to the student. |
| T6 | Leave Daily.co integration off; book. | Booking succeeds with no vendor room. |
| T7 | Push hours + one blocked range + buffer + lead + advance; read `/slots` and `/slots/unavailable`. | Exactly the pushed hours; blocked date explained. |
| T8 | Book with `override_availability`; check `already_overridden`. | Usable for backfill without enabling student double-booking. |
| T9 | Timezone round-trip: DST spring-forward, half-hour zone. | Matches `apps/platform/lib/timezone.ts`. |
| T10 | Connect **no** calendar; push hours; read `/slots`. | Slots offered from availability alone. If not, a new instructor stays unbookable. |

Record T1–T10 in the eval doc's Progress Log before any PR.

Why three of these decide the arc rather than merely informing it:

- **T2 is a premise test, not a quality test.** Q6 says connected-calendar auto-blocking is
  the reason we buy the vendor, so stale sync is not "degraded" — it is the product not
  working. Outside §3.4 #3, the answer is native (C).
- **T3** has no fallback. No correlation id and no custom `form_responses` field code means
  B2 cannot map a vendor booking to a Convex session, and the arc stops.
- **T10** decides whether the second login (Q3) is optional or mandatory for all ~14
  instructors.

---

## 12. Do-not-do list

- Do not change any file under the freeze list in §2.
- Do not enable NeetoCal payments, packages, contracts, or tips.
- Do not enable NeetoCal's Daily.co integration.
- Do not let NeetoCal send client emails or reminders as the primary channel.
- Do not import unmapped vendor bookings as sessions.
- Do not add Clerk SSO, or change any Clerk config/code.
- Do not run `convex deploy`, `supabase db push`, or any command against production from a
  sandbox without explicit operator approval.
- Do not put a real secret in any file, PR, or transcript.
- Do not write a new `HANDOFF.md` for this arc; the eval doc plus Linear are the record.

---

## 13. Verification commands

```bash
# Confirm the stack and the two booking stores
grep -n "^export const createSession" convex/sessions.ts
grep -n "^export const createPending" convex/bookings.ts

# Confirm the platform-native path writes no calendar event
grep -rn "useCreateSession" apps/platform/lib/queries/convex/
grep -rn "events.insert" apps/platform/app/api/bookings/

# Confirm the availability rules are unenforced
grep -rn "blockedDateRanges\|minBookingLeadMinutes" \
  --include=*.ts apps/platform convex | grep -v test

# Confirm the Google hard-stop
grep -n "GOOGLE_CALENDAR_NOT_CONNECTED" \
  "apps/platform/app/api/instructors/[instructorId]/availability/route.ts"

# Confirm staging is isolated from production data (no auth needed — the URL is public)
for h in staging.mentorships.huckleberry.art dev.mentorships.huckleberry.art; do
  echo "=== $h"
  curl -sS "https://$h/" \
    | grep -o '/_next/static/[^"]*\.js' | sort -u > /tmp/c.txt
  while read -r c; do curl -sS --compressed "https://$h$c"; done < /tmp/c.txt \
    | grep -o -E '[a-z0-9-]+\.convex\.cloud' | sort -u
done
# Different deployment names => separate data. Same name => staging writes production.
# Do NOT trust /api/health's "environment" field: it maps NODE_ENV and always says production.
```

---

## 14. Glossary

| Term | Meaning here |
| --- | --- |
| **instructor** | The person teaching. Vendor calls them "host". Never "mentor". |
| **student** | The person learning. Vendor calls them "client". Never "mentee". |
| **session** | A Convex `sessions` row — the record of a meeting (time, consent, video, notes). |
| **booking** | A Convex `bookings` row — a legacy Google-first record, separate from `sessions`. |
| **session pack** | Prepaid bundle of N sessions. Decrements on **completion**, not booking. |
| **seat** | A `seatReservation` linking a student to an instructor with an expiry/grace window. |
| **workspace** | The persistent instructor/student relationship: chat, notes, files, videos. |
| **projection** | A vendor-side copy of a Convex truth. Derived, disposable, reconcilable. |
| **B2** | The recommendation: Convex authoritative for availability + booking; vendor is a projection. |
| **B1** | The escape hatch: vendor authoritative for availability only. |
