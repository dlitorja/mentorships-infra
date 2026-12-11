# DMARC review — 2026-12-11

**Scope:** review aggregate DMARC data and prepare the `p=none` → `quarantine`
step. **No DNS record was changed.** The change requires Dee's go-ahead.

**Status: blocked on report access, and the subdomain has no `rua=`.** The
aggregate reports themselves were not readable from this environment; the DNS
state below was resolved live and is the basis for the recommendation.

How the report was produced and how to finish the review:
[`../runbooks/dmarc-enforcement.md`](../runbooks/dmarc-enforcement.md).

## 1. Observed DNS state (live lookup, 2026-12-11)

Commands: `dig +short TXT _dmarc.<domain> <domain>`.

| Name | Record |
| --- | --- |
| `_dmarc.huckleberry.art` | `v=DMARC1; p=none; rua=mailto:<id>@dmarc-reports.cloudflare.net` |
| `_dmarc.mentorships.huckleberry.art` | `v=DMARC1; p=none;` (no `rua`, no `sp`, no `pct`) |
| `_dmarc.staging.mentorships.huckleberry.art` | `v=DMARC1; p=none;` (no `rua`) |
| `_dmarc.dev.mentorships.huckleberry.art` | none |
| `huckleberry.art` TXT | two `google-site-verification=` records only |
| `mentorships.huckleberry.art` TXT | Vercel verification record only |
| `send.mentorships.huckleberry.art` TXT | `v=spf1 include:amazonses.com ~all` |
| `send.huckleberry.art` TXT | `v=spf1 include:amazonses.com ~all` |
| `resend._domainkey.huckleberry.art` | DKIM public key present |
| `resend._domainkey.mentorships.huckleberry.art` | DKIM public key present |
| `google._domainkey.huckleberry.art` | **none** |
| `huckleberry.art` MX | `1 smtp.google.com` (Google Workspace) |

## 2. Findings

### F1 — Root SPF is still missing (confirmed)

`huckleberry.art` publishes **no `v=spf1` record**. The only TXT values are
Google site-verification tokens. Mail sent from `@huckleberry.art` through
Google Workspace therefore has no SPF result, and SPF alignment cannot pass.

**Do not move the root policy to `quarantine`.**

### F2 — Root mail has no Google DKIM selector either

Google Workspace MX is configured, but `google._domainkey.huckleberry.art` does
not resolve. With no SPF and no published Google DKIM key, a human email from
`@huckleberry.art` has no authenticated, aligned path. Moving the root policy
from `p=none` to `p=quarantine` would put ordinary staff mail at risk of
quarantine or rejection.

The only DKIM key on the root is Resend's (`resend._domainkey`), which signs
application mail sent through Resend, not Google Workspace mail.

**Precondition for any root enforcement:** publish root SPF
(`v=spf1 include:_spf.google.com include:amazonses.com ~all` or the exact set
Dee approves) **and** enable Google Workspace DKIM, then re-review reports.

### F3 — The app subdomain has no `rua=`, so it produces no reports

`_dmarc.mentorships.huckleberry.art` is `p=none` with no `rua=`. Receivers apply
that record to mail whose From domain is exactly `mentorships.huckleberry.art`
and have nowhere to send an aggregate report — so **there is no DMARC data for
the app's sending domain**. The Cloudflare `rua` on the root only collects
reports for messages evaluated against the root policy.

`dev.mentorships.huckleberry.art` has no record of its own; per RFC 7489 it
falls back to the **organizational** domain (`_dmarc.huckleberry.art`), not to
`_dmarc.mentorships...`. `staging.mentorships.huckleberry.art` has its own
`p=none` record with no `rua`, so staging also produces no aggregate reports
(and should stay loose — it sends with test credentials).

### F4 — Application mail looks aligned, but this is inference, not report data

- SPF: `send.mentorships.huckleberry.art` includes `amazonses.com`, and relaxed
  SPF alignment compares the organizational domain, so a `MAIL FROM` on `send.`
  aligns with a From on `mentorships.` (both `huckleberry.art`).
- DKIM: `resend._domainkey.mentorships.huckleberry.art` publishes a key, so
  Resend-signed mail can pass DKIM with relaxed alignment.

This is consistent with a safe quarantine **once reports confirm it**. It is
not a substitute for the reports.

### F5 — `pct` is unset

`pct` defaults to 100. A staged rollout should set it explicitly (`pct=25`
first) so the change is observable and reversible.

## 3. Recommended sequence (for Dee's approval — not executed)

| Step | Change | Enforce? | Why |
| --- | --- | --- | --- |
| 1 | Add `rua=mailto:<id>@dmarc-reports.cloudflare.net` to `_dmarc.mentorships.huckleberry.art` | No (`p=none` stays) | Without it there is no data to review. No mail-flow impact. |
| 2 | Wait ≥ 14 days, then review with `node scripts/dmarc-report.mjs <dir>` | No | Gate: ≥ 99.5% of messages pass, and every failing source is identified as unwanted. |
| 3 | `_dmarc.mentorships...`: `p=quarantine; pct=25` | Partial | Small blast radius; watch reports for 7 days. |
| 4 | Raise `pct=100` on the subdomain | Yes (subdomain) | Only after step 3 shows no legitimate failures. |
| 5 | Root: **hold** at `p=none` until F1/F2 are fixed | No | Root mail is unauthenticated today. |

The exact records for steps 1/3/4 are in the runbook, with the "do not apply"
warning. Step 5 is a deliberate non-action.

**Root SPF remains missing and is the reason the root policy cannot be
enforced.** That is a separate DNS change from the quarantine step and also
needs Dee.

## 4. What was not possible here

- Cloudflare DMARC Management is the `rua` destination; the aggregate reports
  live behind the Cloudflare dashboard. There is no Cloudflare API token or
  mailbox access in this environment, so no report XML was downloaded.
- The script and the review gate are ready; the missing input is the report
  export (or dashboard access), plus Dee's approval for any DNS change.
