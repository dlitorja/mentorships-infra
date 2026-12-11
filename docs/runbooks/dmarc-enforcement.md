# DMARC: review reports and move to quarantine

**Status:** procedure ready; **nothing here is applied.** DNS changes require
Dee's explicit go-ahead. The 2026-12-11 review is
[`../reports/dmarc-review-2026-12-11.md`](../reports/dmarc-review-2026-12-11.md).

Scope: `huckleberry.art` (root, Google Workspace + Resend) and
`mentorships.huckleberry.art` (application mail through Resend).

## 1. Where the reports are

The root `_dmarc` record sends aggregate reports to
`<id>@dmarc-reports.cloudflare.net`, so Cloudflare DMARC Management holds them:

1. Cloudflare dashboard → the `huckleberry.art` zone → **Email** →
   **DMARC Management** (wording varies; the DMARC reports view).
2. Select the reporting period and **Download** the aggregate report ZIP(s).
3. Unzip somewhere outside the repo (they contain source IPs and subjects).

If a report was also delivered to a mailbox, `gzip -d` + `unzip` is enough —
the parser reads the XML directly.

## 2. Summarize a batch

```bash
node scripts/dmarc-report.mjs /tmp/dmarc-reports
node scripts/dmarc-report.mjs /tmp/dmarc-reports --json > /tmp/dmarc-summary.json
```

Output: per-domain pass/fail counts, disposition counts, and a table of failing
source IPs with the DKIM/SPF domains seen. Unit tests live in
`tests/unit/dmarc-report.test.mjs`. Truncated or unrelated XML files are
skipped with a named warning; if every file is unreadable the command exits
non-zero instead of printing a zero-traffic summary.

Read it as:

- **Pass rate** is per message, not per report (`passed / messages`), and it
  uses the receiver's `policy_evaluated` outcome — the same result their DMARC
  engine acted on. Raw DKIM/SPF entries are shown only to explain a failure.
- **Failing sources** are the decision input. A failing source that is a known
  provider with a misconfigured subdomain is a fix; an unknown IP is abuse.
- **Dispositions** show what receivers already did. On `p=none`, everything is
  `none`; after enforcement, legitimate failures become `quarantine`/`reject`
  and are the signal to roll back.

## 3. Gate before enforcement

Do not change `p=` until all of these hold:

| Gate | Threshold |
| --- | --- |
| Reporting window | ≥ 14 consecutive days |
| Message volume | ≥ 100 messages (enough to be meaningful) |
| Pass rate | ≥ 99.5%, or 100% with a documented reason for any failure |
| Unknown failing sources | zero unexplained |
| Alignment mode | `adkim`/`aspf` relaxed (`r`, the default) unless reports prove strict is safe |
| Rollback owner | named, with access to the DNS record |

Current blocker on this gate: `_dmarc.mentorships.huckleberry.art` has **no
`rua=`**, so no reports exist for the app subdomain. Add it first (step 1) and
wait; do not infer from the root reports.

## 4. Proposed DNS changes (NOT APPLIED — needs Dee)

> These are written out so the change is reviewable. Do not paste them into
> Cloudflare without Dee's approval. Nothing in this repo applies DNS changes.

### Step 1 — start collecting subdomain reports (no enforcement)

`_dmarc.mentorships.huckleberry.art` TXT:

```
v=DMARC1; p=none; rua=mailto:<cloudflare-dmarc-report-id>@dmarc-reports.cloudflare.net
```

`p=none` is unchanged. This record only adds a reporting destination; it cannot
change delivery.

### Step 2 — after the gate, partial quarantine

`_dmarc.mentorships.huckleberry.art` TXT:

```
v=DMARC1; p=quarantine; pct=25; rua=mailto:<cloudflare-dmarc-report-id>@dmarc-reports.cloudflare.net
```

### Step 3 — full quarantine on the subdomain

Same record with `pct=100` (or omit `pct`; omission means 100). Only after
step 2 shows no legitimate failures for 7 days.

### Root — deliberately not changed

`_dmarc.huckleberry.art` stays:

```
v=DMARC1; p=none; rua=mailto:<cloudflare-dmarc-report-id>@dmarc-reports.cloudflare.net
```

**Root SPF is missing** and Google Workspace DKIM is not published. Moving the
root to quarantine today would put staff mail at risk. Root enforcement needs,
separately:

1. A root SPF record — candidate
   `v=spf1 include:_spf.google.com include:amazonses.com ~all`, to be confirmed
   against every sender Dee uses (adding an include is not free: the 10-DNS-lookup
   SPF limit applies).
2. Google Workspace DKIM enabled and its `google._domainkey` TXT published.
3. A fresh 14-day report review at the root.

Do not bundle the root SPF/DKIM work into the subdomain quarantine change; they
have different blast radii.

### `sp=` is not used

No `sp=` on either record. Subdomains without their own record fall back to the
**organizational** domain's policy (`_dmarc.huckleberry.art`), not to
`_dmarc.mentorships...`. Keep that in mind for `dev.` and any future hostname.

## 5. Verify and monitor

After any change (done by Dee):

```bash
dig +short TXT _dmarc.mentorships.huckleberry.art
```

Then, for 7 days:

- Re-run the report summary and compare pass rate and dispositions.
- Watch Resend delivery/bounce metrics and the `email.*` ops alerts.
- Watch Dmarcian/Cloudflare for new failing sources.

A change is "working" when pass rate is unchanged and the only new
`quarantine`/`reject` dispositions are on sources already classified as
unwanted.

## 6. Rollback

Set the same record back to `p=none` (keep `rua=`). DNS propagation is the only
delay; DMARC has no other state. If mail is being quarantined at a receiver that
caches policy, allow up to the record's TTL before declaring the rollback
complete.

## 7. Non-goals

- No change to Resend, Google Workspace, or Cloudflare Email Routing config.
- No BIMI, MTA-STS, or TLS-RPT work here.
- No DNS edit from this repo or by an agent; the operator applies it.
