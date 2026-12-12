# Screenshare failures and call telemetry

**Signal:** Axiom events with `event == "call.failure"` (source starts
`useVideoCall.`). Screenshare failures additionally carry `failureKind` and
`displayCapturePermission`.

Related: `apps/platform/lib/video/call-telemetry.ts`,
`apps/platform/lib/video/screen-share-support.ts`,
`apps/platform/lib/hooks/use-video-call.ts`.

## 1. Why this exists

The Dec 11 2026 Daniel New / Joe Sardone call had a screenshare that
failed silently: the browser returned `NotAllowedError` (a permission block),
the hook treated it as a picker dismissal, and the user saw no message or
instructions. The call stayed connected but nothing was shared.

Two changes close that gap:

1. A persistent in-call toast — **Screen sharing is blocked** — with the exact
   browser/OS permission path and a **Try again** action. It is dismissed when a
   share starts, the user leaves, or the user retries.
2. Structured client telemetry for every screenshare and join/leave failure, so
   a silent failure is visible in Axiom with the fields needed to distinguish a
   permission block from a cancel, a missing device, or an unsupported browser.
   Browser events POST to `/api/observability/client`, which re-emits them
   server-side — the browser cannot read `AXIOM_TOKEN` itself.

## 2. Fields

| Field | Meaning |
| --- | --- |
| `event` | Always `call.failure`. |
| `stage` | `screen-share.start`, `screen-share.capture`, `screen-share.daily-event`, `screen-share.timeout`, `join`, `leave`, … |
| `failureKind` | `permission-blocked`, `cancelled`, `device-unavailable`, `unsupported`, `unknown` (screenshare only). |
| `errorName` / `errorMessage` | DOMException name (`NotAllowedError`, `AbortError`, …) and message. |
| `displayCapturePermission` | `granted` / `denied` / `prompt` / `unsupported` from `navigator.permissions.query({name:"display-capture"})`. Safari commonly reports `unsupported`. |
| `browser`, `operatingSystem` | Best-effort from the user agent (`Chrome`, `Safari`, `macos`, `windows`, `linux`, `other`). |
| `touchDevice`, `screenShareSupported`, `secureContext`, `visibilityState` | Environment shape at the time of failure. |
| `workspaceId`, `sessionId` | Correlate with the call. |
| `clientReported`, `clientTimestamp` | Added by the ingest route; `clientTimestamp` is when the browser observed the failure. |

`failureKind: "cancelled"` is reported at `warn`; everything else is `error`
unless the call site says otherwise. A cancel is not a bug.

## 3. Queries

```apl
-- screenshare failures in the last 24h, by kind + OS
['mentorships-web-errors']
| where _time > ago(24h)
| where ['context.event'] == "call.failure"
| where ['context.stage'] startswith "screen-share"
| summarize count() by ['context.failureKind'], ['context.operatingSystem'], ['context.browser']
| order by count_ desc

-- permission blocks with no OS permission signal
['mentorships-web-errors']
| where _time > ago(7d)
| where ['context.event'] == "call.failure"
| where ['context.failureKind'] == "permission-blocked"
| project _time, ['context.stage'], ['context.errorName'], ['context.displayCapturePermission'], ['context.operatingSystem']
| order by _time desc
```

The Axiom field names may be flattened depending on the ingest mapping; if the
bracket form returns nothing, inspect one event and use the flattened keys
shown in the dataset.

## 4. Triage

| `failureKind` | Likely cause | Action |
| --- | --- | --- |
| `permission-blocked` | Browser/OS refused capture (`NotAllowedError`). | User path: macOS System Settings → Privacy & Security → Screen Recording; Windows Settings → Privacy & security → Screen recording. Reopen the browser if macOS asks. |
| `cancelled` | User closed the picker (`AbortError`). | No action; confirm the rate is low and not spiking. |
| `device-unavailable` | No display/window available (`NotFoundError` / `NotReadableError`). | Check the device has a display and is not in a locked/RDP session. |
| `unsupported` | No `getDisplayMedia` (iOS/iPadOS < 27, Android, insecure origin). | Join from a laptop/desktop; confirm HTTPS. |
| `unknown` | Unclassified — inspect `errorName`/`errorMessage`. | Add a classifier rule if a new provider message appears. |

`displayCapturePermission: "unsupported"` does not mean the user is blocked;
Safari does not expose the permission query. Rely on `errorName` there.

## 5. Scope

This is diagnostics, not a new alert. The existing Axiom A1/A6 error-rate
monitors and the ops Discord path still own paging. Do not add a per-session
alert for a single cancelled picker.
