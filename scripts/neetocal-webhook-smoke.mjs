#!/usr/bin/env node
/**
 * HUC-209 NeetoCal webhook smoke test.
 *
 * Sends a signed fixture to a deployed /api/webhooks/neetocal endpoint. It
 * never prints the webhook secret or signature. This is an ops script, not a
 * session-writing tool: the guardrail records/quarantines deliveries and never
 * creates sessions or bookings.
 *
 * Usage (defaults to the canonical staging host):
 *   NEETOCAL_WEBHOOK_SECRET=<from Vercel> \
 *   node scripts/neetocal-webhook-smoke.mjs [--duplicate] [--reject] [--disabled]
 *
 * Override the target only for a non-production preview/local host:
 *   NEETOCAL_WEBHOOK_URL=https://<preview-host>/api/webhooks/neetocal
 *
 * The canonical staging URL is:
 *   https://staging.mentorships.huckleberry.art/api/webhooks/neetocal
 */

import { createHmac, randomUUID } from "node:crypto";

const CANONICAL_STAGING_WEBHOOK_URL =
  "https://staging.mentorships.huckleberry.art/api/webhooks/neetocal";

const url = process.env.NEETOCAL_WEBHOOK_URL || CANONICAL_STAGING_WEBHOOK_URL;
const secret = process.env.NEETOCAL_WEBHOOK_SECRET;

if (!secret) {
  console.error("NEETOCAL_WEBHOOK_SECRET is required");
  process.exit(1);
}

try {
  const parsed = new URL(url);
  if (
    parsed.hostname === "mentorships.huckleberry.art" ||
    parsed.hostname === "dev.mentorships.huckleberry.art"
  ) {
    console.error(
      "Refusing production host (mentorships.huckleberry.art / dev.mentorships.huckleberry.art); this smoke is staging-only."
    );
    process.exit(1);
  }
} catch {
  console.error("NEETOCAL_WEBHOOK_URL is not a valid URL");
  process.exit(1);
}

const args = new Set(process.argv.slice(2));
const expectDisabled = args.has("--disabled");
const checkReject = args.has("--reject");
const checkDuplicate = args.has("--duplicate");

const suffix = randomUUID().slice(0, 8);
const body = JSON.stringify({
  webhook: {
    source: "neetoCal",
    method: "create",
    id: `uuid-smoke-${suffix}`,
    sid: `bk_smoke_${suffix}`,
  },
});

function sign(rawBody, signingSecret) {
  const digest = createHmac("sha256", signingSecret)
    .update(rawBody, "utf8")
    .digest("hex");
  return `sha256=${digest}`;
}

async function post(rawBody, signature) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-neeto-webhook-signature": signature,
    },
    body: rawBody,
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

function fail(message, result) {
  console.error(`FAIL: ${message}`);
  if (result) console.error(JSON.stringify(result));
  process.exitCode = 1;
}

async function main() {
  const signature = sign(body, secret);

  if (checkReject) {
    const rejected = await post(body, "sha256=deadbeef");
    if (rejected.status !== 401) {
      fail(`expected 401 for a bad signature, got ${rejected.status}`, rejected);
    } else {
      console.log("PASS: bad signature rejected with 401");
    }
    return;
  }

  const first = await post(body, signature);
  if (expectDisabled) {
    if (
      first.status !== 200 ||
      !first.body ||
      first.body.ignored !== "neetocal_disabled"
    ) {
      fail(
        `expected 200 ignored when disabled, got ${first.status}`,
        first
      );
    } else {
      console.log("PASS: disabled route ignored the delivery with 200");
    }
    return;
  }

  if (first.status !== 200) {
    fail(`expected 200 for a valid delivery, got ${first.status}`, first);
    return;
  }
  if (first.body?.ignored === "neetocal_disabled") {
    fail("route is disabled; enable the kill switches or run with --disabled", first);
    return;
  }
  if (
    first.body?.ok !== true ||
    first.body?.status !== "quarantined" ||
    first.body?.quarantineReasonCode !== "unknown_booking_sid"
  ) {
    fail(
      "expected ok:true, status:quarantined, reason:unknown_booking_sid for an unmapped smoke SID",
      first
    );
    return;
  }
  console.log(
    `PASS: valid delivery accepted, recorded, and quarantined as unmapped (status ${first.status})`
  );
  console.log(
    JSON.stringify({
      ok: first.body.ok,
      processed: first.body.processed,
      status: first.body.status,
      quarantineReasonCode: first.body.quarantineReasonCode,
      id: first.body.id ?? null,
    })
  );

  if (checkDuplicate) {
    const second = await post(body, signature);
    if (
      second.status !== 200 ||
      second.body?.ok !== true ||
      second.body?.duplicate !== true
    ) {
      fail(`expected a duplicate no-op, got ${second.status}`, second);
    } else {
      console.log("PASS: duplicate delivery was a no-op");
    }
  }

  console.log(
    "Next: confirm the ledger row in /admin/neetocal and confirm no sessions row was created for this booking SID."
  );
}

await main();
