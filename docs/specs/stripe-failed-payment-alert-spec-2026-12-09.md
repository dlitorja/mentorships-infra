# Stripe failed-payment alert + Resend draft — spec

Date: 2026-12-09

Dee directed this via the existing platform Stripe webhook, not n8n.

**Temporary by design.** Mentorships will ultimately move to one-time payments, not recurring subscriptions. When Kajabi subscriptions go away, this alert gets removed. Prefer the smallest implementation that dies cleanly.

## Why

Kajabi subscriptions run on Huckleberry's connected Stripe account `acct_1OkEmyAA6q2u0UjF`. Kajabi emits **no failed-payment webhook** (only Purchase Created, Payment Succeeded, Cart Purchase), so the failure signal must come from Stripe. The platform already takes Stripe webhooks and posts to Discord for refunds, so reuse that path for $0 new spend.

## Step 0 history

- Initial assumption `acct_1SbMQzPDfvNtCoOW` was wrong: 0 subscription invoices.
- Kajabi account has **115 subscriptions / 17 active / 428 invoices**.
- A platform endpoint exists on the platform account; the Kajabi account had none at first.
- Re-ran on Dec 9 around 12:30 CST with `STRIPE_SECRET_KEY_PLATFORM` (`rk_live_`, revision `2026-12-09T18:23:51Z`). All required reads returned 200 and showed **428 subscription invoices**. Example: `in_1UkahWAA6q2u0UjF56FJBVRh`, paid $399, with Kajabi metadata.
- The Kajabi account had 0 webhook endpoints at that time. Dee has since added the endpoint:
  - `we_1UkpgfAA6q2u0UjFlXsol3Po`
  - Active
  - URL: `https://dev.mentorships.huckleberry.art/api/webhooks/stripe`
  - Event: `invoice.payment_failed` only

## What to build

1. **Webhook** `invoice.payment_failed` in `apps/platform/app/api/webhooks/stripe/route.ts`, following the existing `charge.refunded` pattern:
   - Signature is verified upstream by `stripe.webhooks.constructEvent`; the route must accept both the platform and Kajabi signing secrets without breaking existing platform events.
   - Forward to Inngest as `stripe/invoice.payment_failed` with the invoice id.
   - Livemode missing data returns 400 for Stripe retry.
   - Test mode logs a warning and returns 200 with a skipped reason.
   - Do not change `checkout.session.completed` or `charge.refunded`.

2. **Inngest function** modeled on `apps/platform/inngest/functions/payments/process-stripe-refund.ts`:
   - Retrieve the invoice with `customer`, `subscription`, `payment intent`, and `charge` expanded.
   - Capture payer name/email (customer name/email; fallback `invoice.customer_email`), invoice number, amount due, currency, subscription id and plan/product name (Kajabi offer metadata or product name), failure code and human-readable decline message, card brand + last4 if present, attempt count, `next_payment_attempt`, and hosted invoice URL.
   - Match the payer to a platform student record by email **opportunistically** via Convex. Kajabi subscribers may not exist in Convex; a missing match must not fail the alert or draft. Record matched instructor/student only when found.
   - Store one failed-payment record in Convex with the fields above plus:
     - draft subject/body (pre-filled template below)
     - status (`draft`/`sent`/`dismissed`)
     - sent timestamp
     - Resend message id
   - Schema change in `convex/schema.ts`: follow repo convention — open a Linear verification issue at PR time, use `Refs HUC-XX` in the PR description (NOT `Fixes`), and keep the verification issue in Backlog until merge.
   - Dedupe: the same invoice id twice must not create a second draft. Upsert on Stripe invoice id.

3. **Discord ops alert** using the existing helper `apps/platform/lib/notifications/notification-discord.ts` (same channel/webhook as refund alerts):
   - One alert per failed payment: payer name+email, mentorship/offer, amount, failure reason in plain words, attempt count, next retry date, hosted invoice URL, link to admin draft.
   - No payer data outside the ops channel.
   - No auto-email.

4. **Resend draft — NEVER auto-send:**
   - The webhook creates a draft only. Nothing sends without Dee clicking Send.
   - Admin UI: minimal page under `/admin` listing failed-payment drafts, filter by status. Open draft, edit subject/body, Send button.
   - Send path: `packages/emails/src/send.ts` `sendEmail`, kind `transactional`, from `support@huckleberry.art`.
   - Sender resolves via `resolveFrom("transactional")` → `EMAIL_FROM_TRANSACTIONAL` (fallback `EMAIL_FROM`). Verify production value is `support@huckleberry.art`; if not, STOP and report — do not change env vars without Dee.
   - On send: record status `sent`, timestamp, Resend message id. Use an idempotency key per draft so a double-click cannot double-send.
   - Draft template (NO em dashes, plain human voice):
     - Subject: `Your Huckleberry mentorship payment didn't go through`
     - Body: `Hi [first name], your recent mentorship payment of [amount] didn't go through ([plain-words reason]). You can fix it here: [hosted invoice URL]. We'll try again on [next retry date], and your mentorship stays active while we sort it out. If you already updated your card or added funds, you can ignore this. Questions? Just reply to this email or write to support@huckleberry.art. Thanks, Huckleberry Art Academy.`
   - Dee edits copy in the admin UI before sending.

## Testing

Staging first. Use Stripe CLI `stripe trigger invoice.payment_failed` against the staging webhook (sandbox `acct_1SbMRJA4l1a5LDm7`, staging test key, NOT platform test mode).

Verify:

- Discord alert posted all payer fields.
- Exactly one draft per invoice id (fire twice, no duplicate).
- NO email sent by the webhook.
- Admin edit + Send works on staging to a test address and records sent + Resend id.

Then normal `staging` → `main` PR flow. PR merge requires Greptile and/or CodeRabbit approval visible (Greptile primary; fix P1/P2 and re-run). No “mentor”/“mentee” anywhere in code (use instructor/student; “mentorships” only in UI copy). No secrets in PR/commits/docs. Do not touch Clerk.

## Out of scope

- n8n
- auto-sending, dunning, retry automation
- Kajabi-side change
- touching refund/checkout flow

## Removal (when Kajabi subscriptions end)

Delete the `invoice.payment_failed` case, the Inngest function, the Convex table, and the admin page. One small PR.
