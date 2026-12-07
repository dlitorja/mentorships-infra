# Expired-pack refund fixture (HUC-188)

**Decision (Dec 6):** staging fixture first, then one production backdate
pre-launch. W1b's expired-pack branch is the last unverified money path: after
A6 releases an expired pack's seat and returns its inventory unit, a refund must
not release or restore a second time, and a pre-A6 historical pack must not be
retrofitted.

Admin has no "expire" control, so the state is manufactured with three gated
internal helpers. **They operate on a real test-mode purchase**, so the Admin
refund still has an order and payment.

## Safety

- Every helper refuses to run unless `TEST_FIXTURES_ENABLED=true` in **that
  Convex deployment**. Set it for the run, unset it after.
- They are `internal` — CLI/deploy-key only, not callable from the app.
- Staging uses test Stripe. The production run uses one disposable live $5
  purchase and a real refund.
- Use a known test buyer; do not touch a customer's pack.

## Staging

```bash
# Target the staging Convex deployment (hardy-alligator-227).
export CONVEX_DEPLOY_KEY=<COPY_FROM_GITHUB_SECRET_CONVEX_DEPLOY_KEY_STAGING>
npx convex env set TEST_FIXTURES_ENABLED true
```

1. Buy the $5 test product on `staging.mentorships.huckleberry.art` as the test
   buyer (test Stripe). Let fulfilment finish; do not book sessions.
2. Find the pack and record the instructor inventory:
   ```bash
   npx convex run internal.refundFixtures.findFixturePacks '{"email":"<buyer@example.com>"}'
   ```
   Copy `packId`, `mentorshipType`, `oneOnOneInventory` and `groupInventory`.
   Use the count the product consumed (`oneOnOne` vs `group`); that is the
   **post-A6 expected** value.
3. Deplete and backdate. `depletePackForFixture` refuses a pack with a
   scheduled session (the sweep would skip it), so cancel/complete any bookings
   first:
   ```bash
   npx convex run internal.refundFixtures.depletePackForFixture '{"packId":"<packId>"}'
   npx convex run internal.refundFixtures.backdatePackExpiry '{"packId":"<packId>"}'
   ```
4. Run the real expiry sweep:
   ```bash
   npx convex run internal.sessions.checkSeatExpiration
   ```
5. Assert the post-A6 state: pack `expired`, seat `released`, and the
   relevant inventory count equal to step 2.
   ```bash
   npx convex run internal.refundFixtures.getRefundFixtureState '{"packId":"<packId>"}'
   ```
6. Refund in **Admin → Orders** (full refund, test Stripe).
7. Assert the refund did **not** move inventory or the seat:
   - pack `refunded`, `refundClosedAt` set
   - seat still `released`
   - the same inventory count unchanged from step 5
   - the refund result carries `inventoryRestored:false` and
     `reason:"expired_seat_already_released"`
8. Retry the refund once: it must report `alreadyClosed:true` and change
   nothing.
9. Unset the flag:
   ```bash
   npx convex env unset TEST_FIXTURES_ENABLED
   ```

## Production (pre-launch, scheduled)

Same sequence with production credentials, one disposable **live** $5 purchase:

1. `npx convex env set TEST_FIXTURES_ENABLED true` against production.
2. Buy a real $5 pack as the agreed test buyer; note the inventory count used
   by that product.
3. `findFixturePacks`, `depletePackForFixture`, `backdatePackExpiry`.
4. Run `checkSeatExpiration` manually (the hourly cron would also pick it up).
5. Confirm pack `expired`, seat `released`, and the relevant inventory count
   +1 once.
6. Refund via Admin (real Stripe refund); confirm inventory unchanged,
   `inventoryRestored:false`, reason, and an idempotent retry.
7. `npx convex env unset TEST_FIXTURES_ENABLED` — **do not leave it set**.

## Rollback

There is nothing to roll back in code: the helpers only run while the flag is
true, and the fixture pack is a disposable test purchase. If a run is aborted,
unset the flag and leave the test pack as-is; it does not affect other data.

## Access-review pack fixture (HUC-194 and HUC-195 UX)

`createAccessReviewPackFixture` builds the other shape the student UI has to
handle: an **active pack whose access-review date has passed with sessions
left** (HUC-195's verified shape). It is not a money path, so it does not need a
purchase. It creates the pack, one active seat and one active mentorship
workspace for an existing staging test buyer.

Staging (`hardy-alligator-227`):

```bash
export CONVEX_DEPLOY_KEY=<COPY_FROM_GITHUB_SECRET_CONVEX_DEPLOY_KEY_STAGING>
npx convex env set TEST_FIXTURES_ENABLED true

# 4/4 sessions, access-review date three days in the past, pack marked
# notified so the 15-minute access-review cron does not email the buyer.
npx convex run internal.refundFixtures.createAccessReviewPackFixture \
  '{"email":"<test-buyer@example.com>","instructorId":"<instructorId>","sessions":4,"daysPastReview":3}'
```

- The helper **refuses** an email with no `users` row — it will not invent a
  customer. Use an existing staging test buyer.
- `create` always adds a new pack. To re-run in place, call
  `resetAccessReviewPackFixture` with the returned `packId`; it restores the
  same pack/seat/workspace and **refuses a purchased pack** (one with a
  `paymentId`) or a pack that no longer links to the `HUC-194 access-review
  fixture` workspace, so a later purchase can never be overwritten.
- Booking slots come from Google Calendar. With no `instructorId` the helper
  picks an instructor with a connected calendar and fails if none is
  connected. Pass an explicit `instructorId` for a label-only fixture; the
  result then carries `calendarConnected: false` and a warning, and the
  calendar will show no slots.
- Pass `"markNotified": false` to leave the pack unnotified and exercise the
  notice path on the next cron tick.
- Returns `packId`, `seatId`, `workspaceId`, the buyer identity and
  `expiresAt`; `findFixturePacks` and `getRefundFixtureState` verify it
  read-only.

Expected student-facing state: `Active`, session count shown as
`N remaining (access review <date>)`, no "Expired" label, and the pack stays
bookable past the review date (D-2/D-6 — sessions are never forfeited).

Unset the flag when done:

```bash
npx convex env unset TEST_FIXTURES_ENABLED
```
