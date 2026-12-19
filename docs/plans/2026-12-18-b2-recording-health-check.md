# Tech Queue #52 — B2 recording health check (simplified scope)

- **Date:** 2026-12-18
- **Lane:** `ses_work_clef_recording_qa_20261218` / fork `opencode-test-clef-recording-qa`
- **Status:** **IN PROGRESS — shadow/prototype only, not DONE** (pending PR review/merge and approved staging verification)
- **Supersedes:** old Clef/AI recording-QA plan/PR #1323 was closed by coordinator; this lane does **not** revive or merge it and adds **no** Clef/ASR/transcript/policy QA or external AI vendor.
- **Authoritative criteria caveat:** No Tech Queue #52 criteria/labels beyond the dispatch prompt were found in accessible tracking or repo files. Scope below is the prompt's B2 recording health-check scope only; no extra product criteria are invented.

## 1. Scope / guardrails

Implement a small, practical recording health check using B2/playback/FFprobe and
existing repo metadata:

1. B2 object exists, non-empty, and content type.
2. Signed playback URL + HTTP Range request.
3. FFprobe container, streams, codecs, resolution, frame rate, channels, sample rate.
4. Probed duration vs Convex `recordingDurationSeconds` tolerance.
5. Beginning/middle/end decode samples (short clips handled).
6. Audio silence/clipping checks.
7. Black/frozen video checks that allow valid camera-off and screen-share recordings.
8. Expiry/retention and Daily cleanup status consistency.
9. Clear pass/warn/fail reason for every check.
10. Alert only on failures; notification path designed/tested, disabled by default.
11. Temporary copy deleted in finally/cleanup path, verified with tests.
12. Synthetic/corrupt fixtures first; staging verification attempted only if safe
    existing staging credentials/access permit.

**Not changed:** no production writes/alerts/notifications/feature flags, no
DNS/Vercel/webhook/env/secret changes, no merges/promotions, no scheduled/cron
task, no AI/external vendor, no Convex schema/HTTP changes. The new Trigger task
is manual-only and not registered in a schedule; failure alerting is env-gated
off by default.

## 2. Implementation

### Pure runner — `src/trigger/lib/recording-health.ts`

Dependency-injected runner: B2 HEAD, signed URL, Range fetch, temp dir
create/remove, temp download, FFprobe, decode samples, audio/video analysis, and
optional failure alert sender. No network/B2/fs imports; synthetic/corrupt
fixtures run offline.

Checks emitted (each has `outcome: "pass" | "warn" | "fail"` + reason):

| Check id | Rule |
| --- | --- |
| `recording_key` | `recordingUrl` exists and starts with `recordings/` (matches storage guard) |
| `retention_expiry` | Transfer status must be `ready`; finite `recordingExpiresAt` required; future = pass; expired ≤24h = warn (daily cleanup grace); expired >24h = fail (matches `recordingRetentionAudit.ts` 24h threshold) |
| `daily_cleanup_status` | `done` pass; `failed` fail; `pending` pass within 10 min, fail if >10 min (matches `recordingTransferAudit.ts` `PENDING_STUCK_MS`), warn if missing updatedAt; legacy undefined warn |
| `b2_object_exists` | B2 HEAD returns object; missing/error = fail |
| `b2_object_non_empty` | `size > 0`; missing/empty/unknown = fail |
| `b2_content_type` | `video/mp4` pass; other `video/*` warn; missing/non-video = fail |
| `playback_signed_url` | Signed URL issued and `https://` (URL never logged/reported) |
| `playback_range` | HTTP Range `bytes=0-<min(1023,size-1)>` returns 206, matching `content-range`, `video/*` content-type, exact bytes read; otherwise fail |
| `temp_copy_download` | Temporary copy downloaded; create/download failures fail |
| `ffprobe_container` | Valid container format, positive probed duration, ≥1 stream; parse failure fail |
| `video_stream` | Video stream codec/resolution/fps positive; no video stream = warn (audio-only possible) |
| `audio_stream` | Audio stream codec/channels/sample rate positive; missing audio = fail |
| `duration_consistency` | `abs(probed - recordingDurationSeconds) <= max(5s, 5%)`; missing row duration warn; mismatch/invalid probed fail |
| `decode_samples` | Decode start/middle/end 2s windows; duration ≤2s uses one `full` clip sample; any failure fails with window labels |
| `audio_silence` | max volume ≤ -60 dBFS = fail (silent); silence ratio ≥80% or mean ≤ -45 dBFS = warn; unavailable metrics/no audio fail |
| `audio_clipping` | clipped/total samples ≥1% = fail; ≥0.1% = warn; no decoded sample count fail |
| `video_black` | Black ratio ≥50% = warn (camera-off/black video is valid, review only); analysis error fail |
| `video_frozen` | Static/frozen ratio ≥50% = warn (screen-share/camera-off valid, review only); analysis error fail |
| `temp_cleanup` | Temporary copy removed in `finally`; removal failure = fail (and included in failure alert); no copy created = pass |

**Proposed duration tolerance rule:** `max(5 seconds, 5% of
recordingDurationSeconds)`. No duration-specific tolerance exists elsewhere in
this repo; 5s floor covers short clips and integer-second Daily metadata, 5%
scales for long calls. Exported as `DURATION_TOLERANCE` / documented for review.

**Overall status:** `fail` if any check fails; else `warn` if any warns; else
`pass`. Alerts are attempted only when `status === "fail"`, exactly once per
run, payload contains only failed checks (warning count only, no warning
details), and sender errors are recorded without hiding the failed result.

### Runtime adapters — `src/trigger/lib/recording-health-adapters.ts`

- B2 HEAD via `headRecordingFile`; signing via `getRecordingStreamUrl` (300s
  TTL); Range fetch with abort timeout; streams temp download to
  `os.tmpdir()/recording-health-*` with expected-size verification and partial
  file cleanup on failure; temp dir removal via `rm(..., {recursive:true,force:true})`.
- FFprobe JSON parser/adapter (`ffprobe -v error -print_format json -show_format -show_streams`).
- Decode sample adapter (`ffmpeg -progress pipe:1 -ss <start> -i <file> -t <dur> -f null -`);
  non-empty stderr decode errors are fatal and stdout progress must show
  positive out_time/frame/packet decoded output, even when exit code is 0.
- Audio analysis adapter (`silencedetect=noise=-50dB:d=2,volumedetect,astats`)
  with parser for silence duration, max/mean dB, peak count/sample count.
- Video analysis adapter (`blackdetect=d=2:pix_th=0.10,freezedetect=n=-60dB:d=2`)
  with parser for black/frozen durations.
- Failure-only email sender `createEnvGatedFailureAlertSender`: returns
  `"skipped"` unless `RECORDING_HEALTH_ALERTS_ENABLED=true` AND
  `RECORDING_HEALTH_ALERT_EMAIL` + Resend sender/key are set. No env values
  added/synced; default disabled. Enabled sends use `AbortSignal.timeout(10_000)`
  (configurable for tests) so a stalled Resend call returns `"failed"` promptly
  and preserves the health report.

### Manual Trigger task — `src/trigger/recording-health-check.ts`

Plain `task({ id: "recording-health-check" })` with **no cron/schedule**, no
Convex/B2 writes, logs only structured status/check summaries (no signed URLs
or secrets). It accepts explicit session metadata in payload and uses the
runtime deps + env-gated alert sender. Requires separate approval before any
staging/production invocation.

## 3. Local synthetic/corrupt fixture verification

Run locally on fork:

```bash
pnpm exec vitest --config vitest.config.mjs run tests/unit/recording-health.test.ts
```

- **34 tests passed** covering all checks, pass/warn/fail reasons, short clips,
  corrupt/missing/empty B2 objects, range failure modes, corrupt/malformed
  FFprobe fixtures (including nested shape guards such as `streams:[null]`),
  audio silence/clipping thresholds, camera-off/screen-share warnings (never
  failures), cleanup success/failure/partial download, real-fs temp dir cleanup,
  failure-only alerts (pass/warn no alert; fail exactly one alert; cleanup
  failure included; sender failure doesn't hide health failure; alert fetch abort
  timeout returns `failed` promptly), env-gated alert default-disabled, parser
  fixtures, and fake executable FFprobe/FFmpeg adapters (no real ffmpeg needed).
  Decode samples now treat FFmpeg error output and empty/zero-progress output
  (even with exit 0) as failures.
- Synthetic/corrupt fixtures live in
  `tests/unit/fixtures/recording-health-fixtures.ts` and inline fake binaries/
  files created under OS temp dir and removed by tests. No real user recordings
  or external services used.
- Isolated strict TypeScript check of new files/tests passed.

## 4. Staging verification status

**NOT RUN — blocked (no staging mutation attempted).** Checked read-only:

- Process environment has none of `RECORDINGS_BUCKET_NAME`,
  `RECORDINGS_B2_KEY_ID`, `RECORDINGS_B2_APPLICATION_KEY`, `B2_KEY_ID`,
  `B2_APPLICATION_KEY`, `B2_ENDPOINT`, `B2_REGION` (names only checked; no values
  read/printed). Root `.env.local` is absent; `apps/platform/.env.local` also has
  none of those recording/B2 key names (presence-only check).
- `ffprobe`/`ffmpeg` binaries are not installed on this fork (`which ffprobe
  ffmpeg` empty), so real media probe/decode staging path is not available
  locally.
- No approved staging Trigger manual-run credential/path is available in this
  lane; no deploy/env/secret/webhook changes made.

**Safe verification plan once approved:** deploy the manual-only task to
staging with approved staging credentials (RECORDINGS_* staging bucket/key,
FFmpeg build extension or runtime with ffmpeg/ffprobe), upload a tiny synthetic
temp object under `recordings/<synthetic-test-session>/...mp4` in the staging
recordings bucket, invoke `recording-health-check` with synthetic metadata, verify
pass result and range/ffprobe/analysis checks, verify temp cleanup, then delete
every version of the synthetic object and confirm prefix list is empty. Keep
alerts disabled or use a staging-only test recipient only with explicit approval.
Do not touch production bucket, env, schedule, or Convex.

**Owner:** coordinator/Dee for staging credentials/approved run path and
FFmpeg-in-runtime availability; no blocker to offline code/tests/PR.

## 5. Risks / follow-ups

- FFmpeg/FFprobe must exist in the runtime; build extension `ffmpeg` from Trigger
  docs is not currently configured in `trigger.config.ts` — decide whether to
  add per PR/approval (not changed here because no deploy/config changes allowed).
- Bash `astats` peak-count clipping parser is heuristic; validate against real
  synthetic clips with known clipping before enabling alerts.
- Full-object temporary download can be large for long calls; shadow/staging
  synthetic verification uses tiny files. Future production run should add a
  download-size cap or stream analysis/sampling before scheduling.
- Alert email path is designed/tested but intentionally disconnected/disabled;
  wiring to a real recipient/schedule needs separate approval.
- Duration tolerance `max(5s, 5%)` and thresholds are proposed constants; tune
  from staging/real fixture evidence before enforcement.
- Real media fixtures (ffmpeg-generated) and staging run remain to be done after
  approval.

## 6. Tech Queue #52 evidence summary

B2 recording health check ONLY implemented offline with pure injected runner +
Node/B2/FFmpeg adapters + manual unscheduled Trigger task; 32 synthetic/corrupt
tests pass locally; cleanup verified; failure-only alert path tested and disabled
by default; staging verification blocked on missing staging credentials and
ffprobe/ffmpeg binaries (owner coordinator/Dee); no production writes/alerts/
deploy/merge/secrets. Status: **in progress / not done** pending PR review/merge
and approved staging verification.
