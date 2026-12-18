# Tech Queue #52 — Clef recording QA: model-per-job recommendation + shadow plan

- **Date:** 2026-12-18
- **Lane:** `ses_work_clef_recording_qa_20261218` / fork `opencode-test-clef-recording-qa`
- **Status:** **IN PROGRESS — shadow/prep only** (not DONE)
- **Scope readback:** recommend a model per recording-QA job (Clef/Clef-omni vs
  Mammoth/Elephant), specify/prototype shadow QA for recordings, and provide an
  evidence/cost/latency/accuracy plan. **No production writes, alerts,
  notifications, feature enables, real-recording uploads, account creation,
  outreach, or env/secrets/webhook/DNS/Vercel changes.** No vendor API calls
  were made for this work.

> **Tracking caveat:** The read-only tracking snapshot
> (`/tmp/opencode/lane-tracking-latest.md`) contains no Tech Queue #52 entry,
> linked lane note, or authoritative #52 acceptance criteria, and no Linear
> record was consulted/accessible in this lane. Everything below marked
> "proposed" is derived from the dispatch prompt, repo docs/code, and public
> vendor documentation. It is **not** authoritative #52 criteria; Dee/coordinator
> must confirm or amend the checks, labels, thresholds, and gates before any
> live/shadow integration.

## 1. Verified repo context (what recording QA would sit beside)

Read-only inspection of this checkout (`origin/staging` at dispatch time; fresh
branch `feat/clef-recording-qa-shadow`) shows the existing recording pipeline:

- Daily webhook → HMAC verification in `convex/dailyRecordingActions.ts` →
  Trigger.dev `transfer-daily-recording-to-b2` (`src/trigger/recording-transfer.ts`)
  → streams MP4 to B2 under `recordings/{sessionId}/{recordingId}.mp4`.
- Before deleting the Daily copy, the transfer task independently HEADs B2 and
  requires object existence, non-empty, and streamed byte-count match
  (`src/trigger/recording-transfer.ts`, `src/trigger/lib/recording-cleanup.ts`).
- `convex/sessions.ts` (`attachRecordingFromDailyWebhook`,
  `attachRecordingFromB2Upload`) stores recording metadata and readiness state;
  `convex/schema.ts` holds `recordingConsent` / per-party consent,
  `recordingStartedAt`, `recordingUrl`, `recordingExpiresAt`,
  `recordingDurationSeconds`, `recordingTransferStatus`, Daily cleanup state,
  and transfer error/attempt fields.
- `convex/recordingRetention.ts` defaults recording retention to **30 days**
  (configurable via `RECORDING_RETENTION_DAYS`); daily cleanup deletes expired
  B2 objects and retention warnings notify before expiry.
- `src/trigger/notify-recording-ready.ts` gates student notifications on the
  recording actually being visible in the workspace query. **Shadow QA must not
  gate or alter this path, retention, playback, or transfer.**
- Existing ops drift monitors: `convex/audit/recordingTransferAudit.ts` (stuck
  transfer/cleanup buckets), `src/trigger/reconcile-recordings-bucket.ts` /
  `src/trigger/lib/recording-reconciliation.ts` (bucket↔session drift),
  `convex/audit/recordingRetentionAudit.ts`.
- Call duration is capped by `apps/platform/lib/video/constants.ts`
  (`MAX_CALL_DURATION_MS = 4h`), so QA must handle long recordings without
  assuming one short clip fits a vendor request.
- No existing Clef, Clef-omni, Mammoth, or Elephant model integration exists in
  this tree (the only prior mention is an unrelated bundle-audit note that
  Clef-omni is not a Next.js app). This lane adds only the offline shadow
  prototype below; it does not wire any vendor into the pipeline.

## 2. Evidence basis — verified public facts vs assumptions

All public vendor pages below were fetched **2026-12-18**. Vendor docs and
prices can change; re-check before any paid benchmark or integration.

### 2.1 Verified vendor/model facts

| Model | Provider | License / base | Inputs documented | Context | Price (input) | Hosted privacy / retention | Docs verified |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Clef-omni** | Cloudflare Workers AI (`@cf/cloudflare/clef-omni`) | Apache-2.0; post-trained from Qwen3-Omni-30B-A3B-Instruct; 30B MoE (3B active) | Text/JSON, images, **audio, video**; returns typed probabilities for `noul` (yes/no), `choice`, `score` | 64,000 tokens | **$0.15 / M input tokens**; output tokens not charged | Workers AI: **zero data retention** for standard inference, **no training** on Customer Content; operational metadata retained | Model docs + Cloudflare launch blog + HF card |
| **Clef** | Cloudflare Workers AI (`@cf/cloudflare/clef`) | 27B multimodal decision model | Text/JSON, images; concepts table lists video, but model parameter docs only expose `images` — **no audio** | 65,536 tokens | **$0.24 / M input tokens** | Workers AI ZDR/no-training | Model docs + concepts docs |
| **Clef 2** | Cloudflare Workers AI (`@cf/cloudflare/clef-2`) | "highest-quality Clef model" (Cloudflare claim) | Text/JSON, up to 32 images; docs explicitly: **audio and video are not supported; use Clef-omni** | 65,536 tokens | **$0.24 / M input tokens** | Workers AI ZDR/no-training | Model docs + concepts docs |
| **Mammoth-1** | Baseten Model API (`decision-models/baseten-mammoth-27b-latest`) | MIT modifications; Qwen3.5-27B; 27B | **Text, image** input per model page; technical report says both models were **trained on text alone** with frozen vision encoder and plan image/video training later. **No audio/video.** | 16,384 tokens (16k) | **$0.10 / M input tokens** | Baseten: ZDR by default for synchronous Model APIs/Dedicated Inference; inputs/outputs not stored; no training on customer content; operational metadata retained; optional async inputs stored up to 72h (not used) | Model page + HF card + technical report + security page |
| **Elephant-1** | Baseten Model API (`decision-models/baseten-elephant-9b-latest`) | MIT modifications; Qwen3.5-9B; 9B | **Text, image** input per model page; same technical report caveat (trained on text alone); **no audio/video** | 16,384 tokens (16k) | **$0.035 / M input tokens** | Baseten ZDR default/no-training as above | Model page + technical report + security page |

**Clef-omni media limits (verified docs):**

- Audio: max **4 clips/request**, **8 MiB/clip**, **300 seconds/clip**; audio+video
  total **16 MiB decoded/request**. Audio ≈ **780 input tokens/minute**.
- Video: max **2 clips/request**, **16 MiB/clip**, **60 seconds/clip**, sampled at
  2 fps; video+audio total 16 MiB/request. Video ≈ up to **15,400 tokens/minute**
  at max resolution, or about **8,600 frame tokens/minute at 480p** (144
  tokens/s); soundtrack adds about 780 tokens/minute.
- Images: max 4/request (Clef-omni), each 64–1,024 input tokens; 1–64 typed
  questions/request. Media tokens count toward the 64k context; exceeding it
  fails or truncates state.
- Workers AI rate limit for System One models: **500 requests/minute**; 64
  concurrent? Not claimed here — benchmark must measure.

**Latency claims (vendor, not SLA):** Cloudflare's launch blog reports Clef-omni
text-only decisions ≈130 ms median, image ≈150 ms median, audio clips "in a few
hundred milliseconds", and a 21-second video with sound ≈1.5 seconds in one API
call. Baseten's blog claims decision models can be up to 10x faster than
reasoning models but publishes no specific Mammoth/Elephant latency SLA. All
must be measured live.

**Benchmark claims (vendor-reported, not apples-to-apples):**

- Mammoth-1: #1 of 208 on Jev Decision Index 0.4 at 71.24 (vendor/Base Labs
  report); Elephant-1: 62.65, best 9B. Artificial Analysis Decision Index:
  Mammoth 65.9, Elephant 65.2 (Baseten replica/vendor). Base Labs report cites
  Cloudflare Clef at 55.7 on its Decision Index table.
- Clef/Clef-omni family: Cloudflare publishes Decision Index 0.2.1 results
  (Clef-omni, Clef, Clef-flash, Jev) and workflow evals; these are **different
  index editions and mostly text tasks**, not an audio/video QA benchmark. No
  public head-to-head audio/video recording-QA benchmark was found for
  Clef-omni vs Mammoth/Elephant.
- Mammoth-1 technical report notes training includes 16.1% safety/abstention data
  and a trained "I don't know" option; Cloudflare docs stress typed output is not
  guaranteed correct and probabilities/confidence need calibration on your own
  labeled data.

**Decision-model contract (both families):** they return probabilities/choices
for a fixed schema; they do **not** generate free-form text or arbitrary
extracted values. Cloudflare docs say the application owns side effects and must
evaluate thresholds on its own labeled data. Model cards/pricing URLs are listed
in §7.

### 2.2 Assumptions and not-yet-verified items (must be tested or approved)

- No paid/live vendor benchmark was run: no account/API key/DPA approval exists
  in this lane, and uploading real user recordings to third parties is forbidden
  in this phase.
- Token-per-minute estimates for transcripts (≈200 tokens/min) and chunking
  overhead are planning assumptions, not measured values.
- Baseten rate limits, concurrency limits, per-request size/time limits, and
  actual Mammoth/Elephant latency/calibration on our tasks are unknown.
- Clef-omni behavior on long multi-chunk calls, low-bitrate compressed audio,
  accents/languages, screen-share/one-way-audio failures, and adversarial
  speech is unknown.
- Clef (non-omni) video support is inconsistent between docs; it has no
  documented audio parameter, so it is not a candidate for audio QA.
- Mammoth/Elephant image quality is unvalidated (technical report says trained
  on text alone); they are not candidates for raw recording audio/video QA.
- ZDR/no-training are vendor doc claims; legal/privacy review and contractual
  terms (DPA/BAA, data region, retention exceptions, operational metadata) are
  required before any real-user data touches either vendor.
- An ASR/transcript pipeline (e.g. Cloudflare Whisper or Deepgram Nova-3) is a
  separate dependency/cost if transcript-reuse, human audit, or text-only
  Mammoth/Elephant QA is required; those vendors are not in the primary
  candidate set.

## 3. Model recommendation per job

| Job | Inputs / what it answers | Recommended model | Reasoning (verified facts vs inference) | Confidence | What needs a paid/live benchmark |
| --- | --- | --- | --- | --- | --- |
| **J0. Pipeline, storage, consent, retention metadata QA** | Read-only session row + B2 probe: artifact exists/non-empty, `recordings/` key, consent flags, duration consistency, expiry/cleanup state | **No model — deterministic code rules** | Exact checks/thresholds belong in application code per Cloudflare decision-model guidance; existing repo already has transfer/cleanup verification and drift audits. A model adds cost/latency and no determinism. Prototype implements these offline (`src/trigger/lib/recording-qa-shadow.ts`). | **High** | None; verify against approved fixture set and existing prod invariants when wired (separate approval). |
| **J1. Audio/media quality defects** (missing/silent audio, one-way audio, clipping/distortion, no speech vs quiet call) | Short audio windows (5 min or less) from recording; typed yes/no or choice questions | **Clef-omni** | Only candidate documented to accept **audio natively** (wav/mp3) with 64k context; Mammoth/Elephant are text/image only and 16k; Clef has no audio parameter. Avoids building ASR + analyzing audio separately. Audio cost is tiny (~$0.000117/min list). Drawback: no transcript output; 300s clip/4-clip caps require window planning. | **Medium–High** (capability verified; accuracy on our defects unverified) | Yes: labeled synthetic + approved de-identified windows; accuracy/calibration/latency; compare to deterministic signal features (e.g. ffmpeg loudness/EBU R128/astats) as baseline. |
| **J2. Video/visual quality defects** (black/frozen frames, no participant, screen-share-only, blank call) | Short video windows or sampled frames + questions | **Clef-omni** for short video windows (≤60s); consider **Clef 2** on sampled images if video capsule/cost is limiting | Clef-omni docs accept video up to 2×60s/16 MiB, sampled 2 fps with soundtrack; no other candidate documents video (Mammoth/Elephant text/image, trained on text alone; Clef 2 images only). For long calls prefer audio-first + targeted 60s video windows rather than continuous video upload. | **Medium** (video support verified; visual QA accuracy unverified; 60s cap/cost constrain long calls) | Yes: synthetic black/frozen/screen-share clips; compare Clef-omni video windows vs Clef 2 on sampled frames; cost/latency at 60s window scale. |
| **J3. Audio-native content/policy questions when no transcript is needed** (fixed rubric over speech, e.g. whether a specific policy topic/consent statement was spoken) | Audio windows + typed `choice`/`noul`/`score` question | **Clef-omni** | Direct audio comprehension avoids ASR dependency and transcript PII storage; 64k context and cheap per-minute audio. But it returns only probabilities, cannot give transcript/quote evidence; if auditable transcript or arbitrary extraction is required, use J4 instead. | **Medium** (vendor modality verified; policy accuracy unverified) | Yes: labeled audio windows with human-adjudicated labels; measure recall on critical policy positives and false positives; compare against ASR+text pipeline (J4). |
| **J4. Transcript-derived content/policy/safety/rubric QA + metadata** (needs transcript or text evidence) | ASR transcript (chunked) + call metadata + typed rubric questions | **Elephant-1 for bulk low-risk first pass; Mammoth-1 for escalation/high-stakes/hard rubric** (hybrid). Text-only fallback if one vendor is preferred: Clef-omni or Clef 2 (64k context) as alternative, but Mammoth/Elephant publish stronger text decision-index claims. | Both are text decision models (Mammoth 27B #1 vendor claim on Jev 0.4; Elephant 9B cheaper at $0.035/M and likely lower latency). Context is only 16k → chunk transcripts, carry chunk-level outcomes with explicit aggregation rules. They do not accept audio, so ASR is required and becomes an extra vendor/data-handling/cost surface (Whisper list ~$0.0005/min). AI must not treat them as image/AV models (trained on text alone). | **Medium–Low** for vendor leaderboard transfer to our transcript policy QA; **High** that they require ASR for audio | Yes: live text benchmark on our labeled transcript fixtures; elephant vs mammoth accuracy/calibration/latency/cost; escalation threshold; compare with Clef-omni direct audio (J3) to see whether ASR is worth the extra cost/complexity. |
| **J5. Transcript generation, captions, summaries, arbitrary field extraction** | Recording audio/video → free text or arbitrary extracted values | **None of Clef/Clef-omni/Mammoth/Elephant** | Decision models output fixed option probabilities, not free-form text (Cloudflare docs; Baseten docs/technical report). Requires a separate ASR/generative/extraction model (e.g. Whisper for transcript, then generative/extraction model). Out of scope for #52 decision-model recommendation; flag as follow-up if needed. | **High** | Separate evaluation/lane if transcript/summary is a product requirement. |

**Practical default if only one model is picked for a shadow pilot:**
**Clef-omni for J1–J3** (native audio/video, no ASR dependency, low media token
price, Workers AI ZDR claim) + **deterministic code for J0**; defer J4/J5 until
Dee confirms whether transcript-based policy QA is required. If transcript-based
QA is required, pilot **ASR + Elephant-1 first-pass / Mammoth-1 escalation** and
compare against direct Clef-omni on the same labels. Do not use Mammoth/Elephant
for raw audio/video checks.

## 4. Shadow QA spec for recordings (proposed; pending Dee/coordinator approval)

### 4.1 Inputs (read-only, synthetic/fixture first)

- **Session metadata snapshot** (read-only projection of `sessions`): `sessionId`,
  `recordingTransferStatus`, `recordingUrl`, `recordingExpiresAt`,
  `recordingDurationSeconds`, `recordingConsent`,
  `instructorRecordingConsent`/`studentRecordingConsent` when present,
  `recordingDailyCleanupStatus`, plus call timestamps for future timing checks.
- **Recordings-bucket probe:** exists, byte size, probed media duration,
  content type; no B2 write/delete in shadow.
- **Media slices:** synthetic fixtures generated locally first. For future live
  benchmark, only approved synthetic/public or explicitly approved de-identified
  fixtures; no real user recording leaves our infrastructure for a third-party
  vendor without explicit Dee/legal/privacy approval.
- **Text branch only if approved:** ASR transcript chunks + metadata; store
  transcript only in the approved shadow sink with retention/PII policy.

### 4.2 Checks, outputs and proposed thresholds

**Deterministic checks (implemented offline in `recording-qa-shadow.ts`):**

| Check ID | What it verifies | Proposed fail/warn rule |
| --- | --- | --- |
| `artifact_ready` | Ready transfer has `recordings/` key and B2 probe exists with bytes > 0 | Fail if ready but bad key/missing/empty; warn if no probe supplied; skip if transfer not `ready` |
| `object_key_namespace` | `recordingUrl` uses `recordings/` prefix | Fail otherwise (matches storage key guard) |
| `consent_alignment` | Recording artifact exists only with combined `recordingConsent === true`; no explicit per-party `false` | Fail on mismatch |
| `duration_consistency` | Probed media duration matches `recordingDurationSeconds` | Fail if `abs(delta) > max(5s, 5%)`; warn if metadata duration missing; skip without probe |
| `retention_schedule` | Ready recording has a future finite `recordingExpiresAt` | Fail if expired but still ready; warn if missing |
| `daily_cleanup_status` | Daily source cleanup state | Warn if `failed`; pass for `done`/`pending`; skip if legacy undefined |

**Model checks (candidate question set only — labels need Dee/product
confirmation; not authoritative #52 criteria):**

- Audio: `audio_missing` (noul), `one_way_audio` (noul), `audio_severe_clipping`
  (noul), optional severity `score`.
- Video: `video_black_or_frozen` (noul), `participant_visible` (noul) — run on
  sampled/targeted ≤60s windows, not every frame of a 4h call by default.
- Content/policy (audio-direct J3 or transcript J4 depending approval): one
  yes/no per policy rule with explicit instructions/criteria; never ask a
  decision model for free-form summaries. Every critical check is separate so
  output remains auditable and thresholds can be calibrated per check.
- **Proposed operating point (placeholder, mandatory calibration before use):**
  `probability >= 0.85 → flag` (shadow review suggestion), `probability <= 0.15
  → clear`, `0.15 < probability < 0.85 → uncertain` (routes to human review).
  Negative/positive thresholds are stored in one place in the prototype and
  must be tuned from a held-out calibration set; high-stakes checks may require
  stricter thresholds after calibration.
- **No automatic action:** every report has `mode: "shadow"`,
  `actionsTaken: []`, `writesPerformed: 0`, `alertsEmitted: 0`. Outputs are
  review-queue suggestions only, never production emails/bells/retention deeds.

**Shadow output contract (JSON-like):**

```json
{
  "mode": "shadow",
  "sessionId": "<opaque test/fixture id>",
  "generatedAt": 1800000000000,
  "metadataChecks": [
    { "checkId": "artifact_ready", "outcome": "pass", "severity": "info", "detail": "..." }
  ],
  "modelDecisions": [
    {
      "checkId": "one_way_audio",
      "job": "audio_quality",
      "model": "clef-omni",
      "probability": 0.05,
      "verdict": "clear",
      "requiresHumanReview": false,
      "reason": "..."
    }
  ],
  "reviewQueue": [],
  "actionsTaken": [],
  "writesPerformed": 0,
  "alertsEmitted": 0
}
```

### 4.3 Fixture strategy

- **Phase 0 (committed in this prototype, no binaries):** synthetic fixture
  manifest covering clean recording, missing/zero-byte object, bad key prefix,
  consent false/per-party false, duration mismatch/missing, expired/missing
  retention, cleanup failed/legacy, non-ready states, clear/flag/uncertain/missing
  model signals, and adapter failure. Tests use injected fake model signals — no
  network.
- **Synthetic media generation for the approved benchmark (future, local only):**
  generate short recordings with ffmpeg from synthetic audio/tone/speech or
  licensed test assets: clean A/V, silent audio, single-channel/one-way audio,
  clipped audio, black frames, frozen frame, screen-share-only, truncated/short
  file, plus a synthetic timeline simulating 4h duration for chunk-planning and
  a long low-bitrate file for real chunk timing. Never commit large binaries;
  store generation commands/hashes in the fixture manifest. Do not use real
  customer recordings or identifiable voices.
- **Phase 2 real-data option only after approval:** if synthetic fixtures cannot
  represent real defects, Dee must approve a specific de-identified/consented
  sample, storage location, retention, human-labeling process, and whether
  vendor upload is permitted; otherwise keep the benchmark synthetic/public.

### 4.4 Evaluation harness and prototype artifacts

Implemented offline (no vendor imports/network/writes):

- `src/trigger/lib/recording-qa-shadow.ts` — Clef-omni media caps + request
  planner (`planAudioRequests`, `planVideoRequests` enforcing 300s/60s, 4/2 clips,
  8/16 MiB, 16 MiB total, 64k context), deterministic metadata checks, threshold
  policy, shadow report contract, and `runShadowHarness` with injected adapter,
  fail-open adapter-error handling, and metrics (TP/FP/TN/FN, precision, recall,
  F1, FPR, missing/uncertain counts, latency P50/P95).
- `tests/unit/recording-qa-shadow.test.ts` + synthetic fixtures in
  `tests/unit/fixtures/recording-qa-shadow-fixtures.ts` — 14 offline tests;
  verifies fixture expectations, 4-hour chunk planning, cap enforcement, policy
  bands, metrics, fail-open behavior, and shadow-only zero-action invariants.
- No Trigger task registration, no Convex schema/HTTP route, no env vars, no
  vendor SDK/account, no production/staging mutation, no alerts.

### 4.5 Rollout and approval gates

- **G0 (done in branch):** offline fixtures + unit tests + isolated typecheck
  green; PR to `staging` only if green; no merge/deploy.
- **G1 — Dee approval before any live vendor call:** approve vendor/account/API
  key budget, privacy/retention/DPA terms, allowed data class (synthetic/public
  only by default), and benchmark scope. No account creation or paid calls before
  this.
- **G2 — live benchmark (synthetic/public-only unless separately approved):**
  run the benchmark matrix in §5; label with two reviewers/adjudication; meet
  accuracy/calibration/latency/cost gates before any integration work.
- **G3 — staging shadow integration proposal (separate PR/approval):** read-only
  projection + private shadow output sink, still **no writes to production tables
  that affect users, no alerts/notifications, no recording-ready/retention/
  playback coupling**. Only after explicit Dee approval; any real-recording
  upload to a vendor requires written privacy/legal approval.
- **G4 — canary/manual review (still advisory):** operators review shadow queue
  for an agreed window; measure drift/precision/recall and cost vs plan.
- **G5 — any future production action/notification:** separate design + PR +
  approval; shadow does not authorize automatic enforcement.

### 4.6 Failure/rollback handling

- Pre-validate media size/duration/token caps locally before requests; reject
  oversized slices with clear errors rather than relying on vendor failures.
- Timeouts + bounded retries (proposed max 2 retries, exponential backoff with
  jitter), honor 429/5xx, per-run cost/token/time budget cap, circuit breaker on
  consecutive failures. Record adapter error and fail open to metadata-only
  shadow output; **never block transfer, playback, retention, or notifications**.
- Malformed/probabilistic/abstained output → `uncertain`/review, never an action.
- Protect against prompt injection from untrusted recording speech/metadata:
  static question schema, no tool calls/actions from model output, bounded
  instructions/criteria, human review for flags.
- Rollback: disable/disarm shadow job via its own kill switch, revoke vendor key,
  stop spending, delete shadow logs/temp media per retention. No schema
  migration or production data change to undo because shadow adds no schema or
  production writes.

## 5. Evidence, cost, latency, accuracy plan

### 5.1 Metrics

- **Task accuracy:** per-check confusion matrix, precision, recall (sensitivity),
  specificity, FPR, F1/macro-F1; critical-miss rate; missing/failed prediction
  rate; uncertain/abstention rate.
- **Calibration:** Brier score, expected calibration error (ECE) on held-out
  labels; reliability of the 0.85/0.15 operating thresholds; per-job/per-model.
- **Latency:** per-request and end-to-end recording P50/P95/P99, timeout/429/5xx
  rates, throughput at planned concurrency; chunk-level and whole-call latency.
- **Cost:** list price × measured tokens/min/chunk, prompt/overhead retries,
  ASR minutes if used, per recording-minute and per recording; track actual
  invoice vs model.
- **Privacy/operations:** ZDR terms confirmed, no training/logging exceptions
  enabled, data region/DPA status, integration/ops effort, failure modes.

### 5.2 Benchmark matrix

| Axis | Values |
| --- | --- |
| Models / baselines | Deterministic rules (J0); **Clef-omni** (audio/video/text); **Clef** and **Clef 2** (text/images, no audio); **Mammoth-1**, **Elephant-1** (text after ASR); ASR + text pipeline (Whisper baseline; optional Nova-3 comparison); ASR-only/loudness/ffmpeg feature baseline |
| Jobs | J0 metadata; J1 audio defects; J2 video/visual; J3 audio-direct policy; J4 transcript text policy/rubric; J5 separate generative/extraction (not these models) |
| Data sets | Phase 0 synthetic fixture manifest; Phase 1 synthetic/public calibration set; Phase 2 held-out synthetic/public gate set (or separately approved de-identified data); adversarial/edge slice |
| Measurements | Accuracy/recall/precision/F1/confusion; calibration Brier/ECE; latency P50/P95/P99; token usage/cost/minute; error/timeout rates; privacy/ops checklist; qualitative failure review |
| Aggregation | Clef-omni clips/windows → call-level rule (any positive window? max probability? require N consecutive?); ASR transcript chunks → call-level aggregation rule; report both window-level and call-level metrics |

### 5.3 Sample sizes and labeling plan

- **Phase 0 (committed):** synthetic metadata/model-signal fixtures (not a
  statistical accuracy claim; validates harness/chunking/policy/zero-action
  invariants).
- **Phase 1 pilot (directional only):** **120 media windows/clips** = 60 clean +
  60 defective across 8 seeded defect categories (~7–8 positives/category), plus
  **20 full-call E2E runs** (10 clean, 10 seeded timing/latency); use to find
  taxonomy gaps and estimate variance; do not use as final gate.
- **Phase 2 acceptance gate:** **≥400 labeled windows/clips** (e.g. 200 positive
  + 200 negative, stratified with oversampling of rare critical defects) across
  audio/video jobs; for each critical binary check target **≥150 positive
  examples** (Wilson 95% CI around a 0.95 recall is roughly ±0.035) and **≥400
  negatives** (FPR near 0.02 CI roughly ±0.015), pooling only if pre-registered
  and per-class recall is still reported. Add **40 full-recordings** (20 clean,
  20 with known seeded issues, including long/4h-equivalent cases) for
  end-to-end latency/cost and aggregation-rule validation; **3 repeated latency
  runs** per configuration. Use two independent human labelers with adjudication
  for any real/ambiguous media; keep an untouched holdout for final acceptance.
- **Distribution slices:** clean, missing/silent, one-way/single-speaker, long
  silence, clipping/noise, low volume, screen-share-only, black/frozen video,
  short/truncated, multilingual/accented where product requires (or explicitly
  mark unsupported), long call >60 min, 4h boundary, adversarial speech/prompt
  injection attempts, vendor error/rate-limit simulation. Synthetic fixtures can
  validate deterministic and chunking; only human-labeled realistic clips can
  establish real accuracy.

### 5.4 Cost assumptions (list prices fetched 2026-12-18; no paid calls made)

| Model / unit | Formula | Worked example |
| --- | --- | --- |
| Clef-omni audio | $0.15 / M tokens × 780 tokens/min = **$0.000117/audio-min** | 5 min: 3,900 tok ≈ **$0.000585**; 60 min: 46,800 tok ≈ **$0.00702**; 4h: 187,200 tok ≈ **$0.02808** |
| Clef-omni video 480p + audio | $0.15/M × (8,600 + 780) tokens/min = **$0.001407/min** | 60s: ≈ **$0.00141**; 60 min: ≈ **$0.0844** |
| Clef-omni video max-res + audio | $0.15/M × (15,400 + 780) = **$0.002427/min** | 60s: ≈ **$0.00243**; 60 min: ≈ **$0.1456** |
| Clef / Clef 2 | $0.24/M input tokens; image max 1,024 tokens ≈ **$0.000246/image** | text cost = measured tokens × $0.24/M |
| Mammoth-1 | **$0.10/M input tokens** | assume ~200 transcript tokens/min → 60 min ≈ 12k tok ≈ **$0.0012** (chunk instructions add overhead) |
| Elephant-1 | **$0.035/M input tokens** | 60 min ≈ 12k tok ≈ **$0.00042** (assumption) |
| ASR baseline (external; needed for J4 unless self-hosted) | Cloudflare `@cf/openai/whisper` **$0.0005/audio-min**; Deepgram Nova-3 **$0.0052/audio-min** | 60 min Whisper ≈ **$0.03**; 60 min Nova-3 ≈ **$0.312** |

- Clef-omni per-request prompt/question overhead is not included above; at 500
  prompt tokens/request it adds ≈$0.000075/request (<$0.001 for a 12-request 4h
  audio call). Prompt tokens still count toward the 64k context and must be
  included in the request planner.
- **Benchmark call budget estimate** for the Phase 2 plan at list prices:
  400 × 5-min audio Clef-omni ≈ $0.234; 40 × 60-min audio ≈ $0.281; 400 × 60s
  480p video ≈ 400 min × $0.001407 ≈ $0.563; 400 × 10k-token text calls
  Mammoth ≈ $0.40 / Elephant ≈ $0.14; Whisper for 40×60min ≈ $1.20. Model/API
  calls total **well under $5 list price** (exclude retries/overhead); a
  conservative budget cap of **≤$25** covers retries, Clef/Clef-2 comparisons,
  and unexpected per-request overhead. Human labeling time, fixture generation,
  and engineering are excluded. **No spend authorized yet — Dee approval
  required.**

### 5.5 Proposed latency targets (to validate live; vendor claims are not SLAs)

| Path | Proposed target | Rationale / caveat |
| --- | --- | --- |
| Deterministic J0 metadata checks | ≤1 s P95 local/read-only per recording | Pure rules, no network; actual read latency depends on caller projection |
| Clef-omni per ≤300s audio clip | P50 ≤1 s, P95 ≤3 s | Vendor claims audio clips "a few hundred ms" (blog); verify with media size/network |
| Clef-omni 60-min audio (12 clips → 3 requests of 4 clips, concurrency 3–4) | P95 ≤30 s end-to-end, hard timeout 120 s | Chunk count from planner; verify vendor per-request latency for 20-min packed requests |
| Clef-omni 4h audio (48 clips → 12 requests, concurrency 4) | P95 ≤120 s end-to-end, hard timeout 300 s | Must benchmark real packed-request latency; if slower, reduce concurrency target or schedule async |
| Clef-omni 60s video window | P95 ≤5 s per window | Vendor reports 21s video ~1.5s; measure 60s/480p/max-res |
| Text decision (≤8k-token chunk) | Elephant-1 P95 ≤1.5 s; Mammoth-1 P95 ≤3 s per request | Vendor gives no concrete SLA; Baseten blog only claims up to 10x vs reasoning models. Verify live |
| ASR baseline (if J4) | Whisper P95 ≤1× real-time per call (or batch async budget), hard cap | ASR latency is extra end-to-end stage; measure separately |

End-to-end target for a 60-min call including ASR + text branch: keep this as a
separate budget after live measurement; do not promise a single number before
ASR vendor/region is chosen. Shadow work must always enforce hard timeouts and
fail open.

### 5.6 Proposed accuracy/calibration acceptance gates (pending Dee/coordinator)

- Critical binary checks: **recall ≥ 0.95**, **precision ≥ 0.85**, **FPR ≤ 0.05**
  at the calibrated operating point on the held-out gate set; zero silent
  missing-prediction failures (missing/error rate ≤1% and always routed to
  review, never `clear`).
- Non-critical binary/choice checks: **macro-F1 ≥ 0.85**, per-class recall
  ≥ 0.80; score checks: report weighted score distribution, no single-number
  threshold until calibration.
- Calibration: **ECE ≤ 0.05** and **Brier ≤ 0.10** on held-out labeled data;
  uncertain band routes to review; clean-case uncertain rate ≤10% and
  intentionally ambiguous/unsupported cases ≥80% routed to review (tune with
  reviewers to avoid alert fatigue).
- Privacy/ops gates: legal/privacy approval + ZDR/no-training terms confirmed;
  no unapproved data uploads; cost/latency within budget; human review workflow
  agreed.

### 5.7 Unknown-data gaps

1. Authoritative Tech Queue #52 criteria/acceptance labels/thresholds are absent
   from the lane tracking snapshot; this document proposes them.
2. No paid/live vendor accounts, keys, DPAs, or spend approval in this lane; no
   live accuracy/latency numbers exist yet.
3. No public head-to-head audio/video recording-QA benchmark for Clef-omni vs
   Mammoth/Elephant; vendor leaderboard editions and tasks differ; Mammoth/Elephant
   image/AV capabilities are not validated.
4. Real-world domain drift: accents/languages, noisy audio, screen-share calls,
   one-way audio failure patterns, long 4h calls, and adversarial speech/prompt
   injection are unmeasured.
5. Baseten rate limits/concurrency/SLA/regions and Clef-omni actual per-request
   latency for packed 20-min audio requests are not documented in fetched pages.
6. Human-labeled ground truth and labeling process for QA defects do not exist
   yet; need reviewer time and adjudication.
7. Transcript/summary product requirements are unknown; if needed, J5 requires a
   separate ASR/generative/extraction evaluation.

## 6. Blockers and next decision

- **Owner Dee / coordinator:** confirm authoritative #52 criteria and whether
  the proposed checks/labels/thresholds/gates in this document are acceptable;
  decide vendor/account/privacy path and budget for any live benchmark; approve
  or reject any real-recording handling (default: no real recordings uploaded to
  third parties).
- **Owner Dee (one exact next decision):** **Approve a synthetic/public-only paid
  live benchmark (≤$25 list-price budget) of Clef-omni audio/video and an
  ASR + Elephant-1/Mammoth-1 text pipeline on the §5 fixture plan, or keep this
  work at offline spec/prototype only — and confirm whether transcript-derived
  policy QA (J4/J5) is in #52 scope.**
- **Status:** Tech Queue #52 stays **IN PROGRESS — shadow/prep only**, not DONE.

## 7. Sources

- Cloudflare, "Introducing Clef-omni with full multimodality, plus a faster Clef
  and a cheaper Clef-flash" (2026-10-09):
  https://blog.cloudflare.com/clef-faster-cheaper-multimodal
- Cloudflare Workers AI model docs:
  - https://developers.cloudflare.com/workers-ai/models/clef-omni/
  - https://developers.cloudflare.com/workers-ai/models/clef/
  - https://developers.cloudflare.com/workers-ai/models/clef-2/
  - https://developers.cloudflare.com/workers-ai/concepts/decision-models/
  - https://developers.cloudflare.com/workers-ai/platform/pricing/
  - https://developers.cloudflare.com/workers-ai/platform/limits/
  - https://developers.cloudflare.com/workers-ai/platform/data-usage/
- Hugging Face: https://huggingface.co/Cloudflare/clef-omni
- Baseten/Base Labs, "The top ranked decision models in the world: mammoth-1 and
  elephant-1" (2026-10-21, updated 2026-11-02):
  https://www.baseten.co/blog/the-best-decision-models-in-the-world-mammoth-1-and-elephant-1/
- Baseten model pages:
  - https://www.baseten.co/library/mammoth-1/
  - https://www.baseten.co/library/elephant-1/
  - https://www.baseten.co/security/
- Base Labs technical report:
  https://labs.baseten.co/articles/mammoth-1-and-elephant-1-frontier-decision-models
- Hugging Face: https://huggingface.co/baselabs/mammoth-1 (and elephant-1)
