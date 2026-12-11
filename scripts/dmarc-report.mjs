#!/usr/bin/env node
/**
 * Summarize DMARC aggregate (RUA) XML reports.
 *
 * DMARC aggregate reports are XML files a receiver emails to the address in
 * the domain's `rua=` tag. Cloudflare DMARC Management collects them for
 * `huckleberry.art`; download the ZIP(s) from the dashboard, unzip, and point
 * this script at the directory.
 *
 *   node scripts/dmarc-report.mjs ./dmarc-reports
 *   node scripts/dmarc-report.mjs ./dmarc-reports --json > summary.json
 *
 * The output is deliberately pass/fail oriented: the decision to move from
 * `p=none` to `p=quarantine` needs "which legitimate sources would break?",
 * not a raw record dump.
 *
 * No dependencies. Aggregate reports are machine-generated XML with a stable,
 * namespaced-free shape; this parser reads the documented tags and ignores
 * anything else. It is a reporting tool, not a validator.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Last two labels. Enough for `*.huckleberry.art`; not a public-suffix list. */
export function orgDomain(domain) {
  if (!domain) return "";
  return domain.toLowerCase().replace(/\.$/, "").split(".").slice(-2).join(".");
}

function tag(block, name) {
  const match = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return match ? match[1].trim() : null;
}

function blocks(block, name) {
  return [...block.matchAll(new RegExp(`<${name}[^>]*>[\\s\\S]*?</${name}>`, "g"))].map(
    (match) => match[0],
  );
}

/**
 * Minimal shape check: a truncated export, a ZIP directory listing, or an
 * unrelated XML file must not silently contribute zero traffic to a batch.
 * Returns a reason string, or null when the document looks like an aggregate
 * report.
 */
export function validateReport(xml) {
  if (!/<feedback[\s>]/.test(xml)) return "missing <feedback> root";
  if (!/<policy_published[\s>]/.test(xml)) return "missing <policy_published>";
  if (!/<record[\s>]/.test(xml)) return "no <record> entries";
  return null;
}

export function parseDmarcXml(xml) {
  const metadataBlock = tag(xml, "report_metadata") ?? "";
  const policyBlock = tag(xml, "policy_published") ?? "";
  const dateRange = tag(metadataBlock, "date_range") ?? "";

  const policy = {
    domain: tag(policyBlock, "domain") ?? "",
    p: tag(policyBlock, "p") ?? "",
    sp: tag(policyBlock, "sp"),
    pct: tag(policyBlock, "pct"),
    adkim: tag(policyBlock, "adkim"),
    aspf: tag(policyBlock, "aspf"),
  };

  const records = blocks(xml, "record").map((recordBlock) => {
    const row = tag(recordBlock, "row") ?? "";
    const evaluated = tag(row, "policy_evaluated") ?? "";
    const auth = tag(recordBlock, "auth_results") ?? "";

    const authDkim = blocks(auth, "dkim").map((entry) => ({
      domain: tag(entry, "domain") ?? "",
      result: tag(entry, "result") ?? "",
    }));
    const authSpf = blocks(auth, "spf").map((entry) => ({
      domain: tag(entry, "domain") ?? "",
      result: tag(entry, "result") ?? "",
    }));

    const identifiers = tag(recordBlock, "identifiers") ?? "";
    const headerFrom = tag(identifiers, "header_from") ?? policy.domain;
    const relaxed = orgDomain(headerFrom);
    const passFor = (entries) =>
      entries.some(
        (entry) =>
          entry.result === "pass" &&
          (entry.domain === headerFrom || orgDomain(entry.domain) === relaxed),
      );

    const dkimAligned = passFor(authDkim);
    const spfAligned = passFor(authSpf);
    const evaluatedDkim = tag(evaluated, "dkim") ?? "";
    const evaluatedSpf = tag(evaluated, "spf") ?? "";

    return {
      sourceIp: tag(row, "source_ip") ?? "",
      count: Number.parseInt(tag(row, "count") ?? "0", 10) || 0,
      disposition: tag(evaluated, "disposition") ?? "none",
      evaluatedDkim,
      evaluatedSpf,
      headerFrom,
      authDkim,
      authSpf,
      dkimAligned,
      spfAligned,
      // The receiver's policy_evaluated result is the DMARC outcome. Raw
      // auth results are kept to explain *why* a message failed; recalculating
      // alignment here would ignore strict adkim/aspf and HELO-scoped SPF.
      dmarcPass:
        evaluatedDkim.toLowerCase() === "pass" ||
        evaluatedSpf.toLowerCase() === "pass",
    };
  });

  return {
    metadata: {
      orgName: tag(metadataBlock, "org_name") ?? "",
      reportId: tag(metadataBlock, "report_id") ?? "",
      begin: Number.parseInt(tag(dateRange, "begin") ?? "0", 10) || null,
      end: Number.parseInt(tag(dateRange, "end") ?? "0", 10) || null,
    },
    policy,
    records,
  };
}

export function summarizeReports(reports) {
  const totals = {
    reports: reports.length,
    messages: 0,
    passed: 0,
    failed: 0,
    dispositions: { none: 0, quarantine: 0, reject: 0 },
  };
  const byDomain = new Map();
  const failingSources = new Map();

  for (const report of reports) {
    for (const record of report.records) {
      // Group by the actual sender domain, not the policy domain: a report can
      // cover a subdomain evaluated under an inherited parent policy.
      const domain =
        record.headerFrom || report.policy.domain || "unknown";
      const entry =
        byDomain.get(domain) ??
        {
          domain,
          policy: report.policy.p,
          subdomainPolicy: report.policy.sp,
          pct: report.policy.pct ?? "100",
          messages: 0,
          passed: 0,
          failed: 0,
          failingSources: new Set(),
        };
      byDomain.set(domain, entry);
      totals.messages += record.count;
      entry.messages += record.count;

      // Count what the receiver did for every message, including passes:
      // disposition totals describe delivery, not just failures.
      const disposition = record.disposition.toLowerCase();
      if (disposition in totals.dispositions) {
        totals.dispositions[disposition] += record.count;
      }

      if (record.dmarcPass) {
        totals.passed += record.count;
        entry.passed += record.count;
        continue;
      }

      totals.failed += record.count;
      entry.failed += record.count;
      entry.failingSources.add(record.sourceIp);

      const key = `${record.sourceIp}|${record.headerFrom}`;
      const source =
        failingSources.get(key) ??
        {
          sourceIp: record.sourceIp,
          headerFrom: record.headerFrom,
          count: 0,
          dkim: new Set(),
          spf: new Set(),
        };
      source.count += record.count;
      for (const entry of record.authDkim) {
        source.dkim.add(`${entry.domain}:${entry.result}`);
      }
      for (const entry of record.authSpf) {
        source.spf.add(`${entry.domain}:${entry.result}`);
      }
      failingSources.set(key, source);
    }
  }

  return {
    totals,
    byDomain: [...byDomain.values()].map((entry) => ({
      ...entry,
      failingSources: [...entry.failingSources],
    })),
    failingSources: [...failingSources.values()]
      .map((source) => ({
        ...source,
        dkim: [...source.dkim],
        spf: [...source.spf],
      }))
      .sort((a, b) => b.count - a.count),
  };
}

function pct(part, whole) {
  if (!whole) return "0.0%";
  return `${((part / whole) * 100).toFixed(1)}%`;
}

export function renderMarkdown(summary, { source = "DMARC aggregate reports" } = {}) {
  const { totals, byDomain, failingSources } = summary;
  const lines = [
    `# DMARC aggregate summary`,
    "",
    `Source: ${source}`,
    "",
    `| Metric | Value |`,
    `| --- | --- |`,
    `| Reports | ${totals.reports} |`,
    `| Messages | ${totals.messages} |`,
    `| DMARC pass | ${totals.passed} (${pct(totals.passed, totals.messages)}) |`,
    `| DMARC fail | ${totals.failed} (${pct(totals.failed, totals.messages)}) |`,
    `| Dispositions | none ${totals.dispositions.none}, quarantine ${totals.dispositions.quarantine}, reject ${totals.dispositions.reject} |`,
    "",
    "## By domain",
    "",
    "| Domain | Policy | sp | pct | Messages | Pass | Fail |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const entry of byDomain) {
    lines.push(
      `| ${entry.domain} | ${entry.policy || "—"} | ${entry.subdomainPolicy || "—"} | ${entry.pct} | ${entry.messages} | ${entry.passed} (${pct(entry.passed, entry.messages)}) | ${entry.failed} |`,
    );
  }

  lines.push("", "## Failing sources", "");
  if (failingSources.length === 0) {
    lines.push("None — every counted message passed DMARC alignment.");
  } else {
    lines.push(
      "| Source IP | Header From | Messages | DKIM seen | SPF seen |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const source of failingSources) {
      lines.push(
        `| ${source.sourceIp} | ${source.headerFrom} | ${source.count} | ${source.dkim.join(", ") || "—"} | ${source.spf.join(", ") || "—"} |`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

function xmlFiles(path) {
  const stat = statSync(path);
  if (stat.isFile()) return [path];
  return readdirSync(path)
    .filter((name) => name.toLowerCase().endsWith(".xml"))
    .map((name) => join(path, name));
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const target = args.find((arg) => !arg.startsWith("--"));
  if (!target) {
    console.error(
      "Usage: node scripts/dmarc-report.mjs <report.xml|directory> [--json]",
    );
    process.exit(1);
  }

  const files = xmlFiles(target);
  if (files.length === 0) {
    console.error(`No .xml files found in ${target}`);
    process.exit(1);
  }

  const reports = [];
  const rejected = [];
  for (const file of files) {
    const xml = readFileSync(file, "utf8");
    const reason = validateReport(xml);
    if (reason) {
      rejected.push({ file: basename(file), reason });
      continue;
    }
    reports.push(parseDmarcXml(xml));
  }

  if (rejected.length > 0) {
    console.error(
      `Skipped ${rejected.length} unreadable file(s): ` +
        rejected.map((entry) => `${entry.file} (${entry.reason})`).join(", "),
    );
  }
  if (reports.length === 0) {
    console.error("No readable DMARC aggregate reports in the input.");
    process.exit(1);
  }

  const summary = summarizeReports(reports);
  summary.rejected = rejected;

  if (json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(
    renderMarkdown(summary, {
      source: `${files.length} file(s) under ${basename(target) || target}`,
    }),
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
