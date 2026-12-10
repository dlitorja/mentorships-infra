# PayPal sandbox route on the edge Worker

**Status:** code landed on `staging`; Worker deployment and webhook re-point are
separate operator steps.
**Date:** 2026-12-09
**Scope:** `apps/edge-functions` — `POST /webhooks/paypal/sandbox`

## Why

The edge Worker serves the live Huckleberry Mentorships PayPal webhook
(`4YD82755W3261861U`). A second, sandbox webhook
(`6PC902818N594663Y`) also points at the Worker, but the Worker ran with a
single `PAYPAL_MODE` / `PAYPAL_WEBHOOK_ID` pair, so it could only verify the
live delivery. The sandbox delivery failed every time.

The sandbox route fixes that without touching the live route:

| Route | Credentials | Webhook id | Downstream |
|---|---|---|---|
| `POST /webhooks/paypal` | `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` (live deployment) | `PAYPAL_WEBHOOK_ID_LIVE` or `PAYPAL_WEBHOOK_ID` | Live Inngest/Convex |
| `POST /webhooks/paypal/sandbox` | `PAYPAL_CLIENT_ID_SANDBOX` / `PAYPAL_CLIENT_SECRET_SANDBOX` | `PAYPAL_WEBHOOK_ID_SANDBOX` | **None** — verify, log, `200` only |

The sandbox route deliberately does **not** call Inngest or Convex. A valid
sandbox capture with a crafted `custom_id` must never be able to fulfil a real
production order. Staging fulfilment stays on the staging app's own PayPal
webhook (`7NV57473GR9267804` → `https://staging.mentorships.huckleberry.art/api/webhooks/paypal`).

## Required Worker secrets

Set these on the production Worker (values come from the PayPal Developer
sandbox app; never commit them):

| Secret | Purpose |
|---|---|
| `PAYPAL_CLIENT_ID_SANDBOX` | Sandbox app client id |
| `PAYPAL_CLIENT_SECRET_SANDBOX` | Sandbox app client secret |
| `PAYPAL_WEBHOOK_ID_SANDBOX` | `6PC902818N594663Y` |

`PAYPAL_MODE`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, and the live
webhook id stay as they are. The sandbox route refuses to start its
acknowledgement path if the sandbox pair is missing, so a live deployment can
never silently fall back to live credentials.

```bash
cd apps/edge-functions
pnpm exec wrangler secret put PAYPAL_CLIENT_ID_SANDBOX
pnpm exec wrangler secret put PAYPAL_CLIENT_SECRET_SANDBOX
pnpm exec wrangler secret put PAYPAL_WEBHOOK_ID_SANDBOX
```

## Deploy and re-point (after merge, separate step)

1. Deploy the Worker from `staging`/`main` through the normal release path.
2. Confirm the live webhook is healthy. Do not edit the live webhook.
3. In the PayPal Developer dashboard, change sandbox webhook **only**
   `6PC902818N594663Y` to:

   ```text
   https://mentorships-edge-functions.huckleberryartinc.workers.dev/webhooks/paypal/sandbox
   ```

4. Send a sandbox test event. Expect `200` and
   `"source":"webhooks/paypal/sandbox"` with no Inngest dispatch.
5. Leave the sandbox webhook in place after verification; remove it only once
   the sandbox Worker path is confirmed working and Dee agrees.

## Local verification

```bash
cd apps/edge-functions
pnpm exec wrangler dev
```

Use a gitignored `.dev.vars` (never committed) with the sandbox secret names
above. An unsigned test payload should return `400 Invalid signature` and log
`"mode":"sandbox"`; the unit tests cover the valid-signature path and assert
that no Inngest client is created for sandbox events.
