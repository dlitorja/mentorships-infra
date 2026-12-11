# LCP monitoring (PageSpeed Insights → Trigger.dev)

**Task:** `lcp-monitor` in `src/trigger/lcp-monitor.ts`
**Schedule:** `0 */6 * * *` (every six hours, UTC), attached by the declarative
`cron` on `schedules.task` during the Trigger.dev deploy.
**Status:** code complete and typechecked; **not deployed and not running** —
`PAGESPEED_API_KEY` is the blocker.

Related: [`trigger-deploy.md`](./trigger-deploy.md) (staging-first deploy +
the short-lived key), `src/trigger/lib/lcp.ts` (pure logic),
`tests/unit/lcp-monitor.test.ts`.

## 1. Why PageSpeed Insights and not Lighthouse here

The VM has no usable Chrome, so a local Lighthouse run is not an option. The
PageSpeed Insights API runs Lighthouse in Google's infrastructure and returns:

- the **lab** LCP from a synthetic mobile Lighthouse run, and
- the **field** LCP (p75) from the Chrome UX Report, when the URL has enough
  traffic.

The task reports both and alerts on the field value when it exists, otherwise
the lab value.

## 2. What it checks

Default targets (override with `LCP_MONITOR_URLS`):

| URL | Surface |
| --- | --- |
| `https://mentorships.huckleberry.art/` | marketing |
| `https://dev.mentorships.huckleberry.art/` | platform |
| `https://drive.huckleberry.art/` | Huckleberry Drive |

Four runs/day × three URLs = **12 PSI calls/day**, comfortably inside the free
quota. Requests are sequential to avoid burst rate limits; each has a 90s
timeout and the task allows 10 minutes.

## 3. Configuration

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `PAGESPEED_API_KEY` | **yes** | — | Google Cloud API key with the PageSpeed Insights API enabled. Restrict the key to that API. |
| `LCP_MONITOR_URLS` | no | the three targets above | Comma-separated http(s) URLs; invalid entries fail the run loudly. |
| `LCP_ALERT_THRESHOLD_MS` | no | `4000` | Alert when the effective LCP is **above** this. 4000 ms is the Core Web Vitals "poor" boundary. |
| `LCP_ALERT_EMAIL` | no | `CONVEX_BACKUP_ALERT_EMAIL` | Alert recipient. If neither is set, a regression is logged but no email is sent. |

`trigger.config.ts` syncs all four when non-empty and skips a
`PAGESPEED_API_KEY` that is still the `[SENSITIVE]` template placeholder, so a
redacted local env cannot push an unusable key. Set the real key in the
Trigger.dev dashboard (the CLI also pushes it when present).

## 4. Behaviour

- **No key:** logs a warning and returns `{ skipped: true, reason: "PAGESPEED_API_KEY not configured" }`. The run succeeds so the schedule does not page every six hours before the key exists.
- **Per-URL failure:** records the failure, continues with the other URLs. If **every** URL fails, the task throws — that is a real key/API outage, not "no data".
- **No LCP value:** a URL with neither lab nor field data is reported as `unknown`, not treated as a regression.
- **Regression:** one email per run listing every URL above the threshold, with lab value, field value, performance score, and source. If Resend rejects or the send throws, the task **fails** so its retry runs; a silently dropped alert is worse than a duplicate one.
- **Return value:** `{ checked, failed, failures, regressions, results }`, retained in Trigger.dev run history.

## 5. Setup (operator)

1. In Google Cloud, create/select a project, enable **PageSpeed Insights API**, create an API key, and restrict it to that API (and optionally the Trigger.dev egress IPs — PSI is a public API, so API restriction is the practical control).
2. Put the key in the Trigger.dev environment as `PAGESPEED_API_KEY` (dashboard; never commit it).
3. Optionally set `LCP_ALERT_EMAIL` and `LCP_MONITOR_URLS`.
4. Deploy through `docs/runbooks/trigger-deploy.md` — staging first.
5. Run the task once from the Trigger.dev Test page and confirm a result row includes `labLcpMs`/`fieldLcpMs`.

Until step 1–2 happen, the scheduled task is inert (skipped), which is the
intended state for this PR.

## 6. When an alert fires

1. Open the run in Trigger.dev; compare `labLcpMs` vs `fieldLcpMs`. A lab-only regression after a deploy is usually a new render-blocking asset or an image change; a field regression is what users feel.
2. Check the URL directly (mobile throttling simulated by PSI is strict).
3. Common causes in this stack: an oversized hero image or font, a new client component that delays the hero, a slow Convex query on the landing route, or Vercel cold starts.
4. Fix, deploy through staging, then re-run the task to confirm the value drops.

Do not lower the threshold to make an alert disappear. If the product decides
4000 ms is too strict, change `LCP_ALERT_THRESHOLD_MS` deliberately and record
why.

## 7. Quota and cost

- PSI is free with a key; the quota is per-project per-day. At 12 calls/day this is not a concern.
- Trigger.dev compute is negligible (a few seconds per run).
- No B2/storage writes, no blobs, no production data touched.

## 8. Blocker

**No Google Cloud API key is available in this environment.** The task cannot
be exercised end-to-end until an operator creates the key and sets it in
Trigger.dev. The task structure is complete, typechecked, and unit-tested; the
no-key path is the safe default.
