import { describe, expect, it } from "vitest";
import {
  orgDomain,
  parseDmarcXml,
  renderMarkdown,
  summarizeReports,
} from "../../scripts/dmarc-report.mjs";

const REPORT = `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>example.net</org_name>
    <email>noreply-dmarc@example.net</email>
    <report_id>report-1</report_id>
    <date_range><begin>1765411200</begin><end>1765497599</end></date_range>
  </report_metadata>
  <policy_published>
    <domain>mentorships.huckleberry.art</domain>
    <p>none</p>
    <sp>none</sp>
    <pct>100</pct>
    <adkim>r</adkim>
    <aspf>r</aspf>
  </policy_published>
  <record>
    <row>
      <source_ip>203.0.113.10</source_ip>
      <count>12</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated>
    </row>
    <identifiers><header_from>mentorships.huckleberry.art</header_from></identifiers>
    <auth_results>
      <dkim><domain>mentorships.huckleberry.art</domain><result>pass</result></dkim>
      <spf><domain>send.mentorships.huckleberry.art</domain><result>pass</result></spf>
    </auth_results>
  </record>
  <record>
    <row>
      <source_ip>198.51.100.7</source_ip>
      <count>3</count>
      <policy_evaluated><disposition>none</disposition><dkim>fail</dkim><spf>fail</spf></policy_evaluated>
    </row>
    <identifiers><header_from>mentorships.huckleberry.art</header_from></identifiers>
    <auth_results>
      <dkim><domain>spoof.example</domain><result>fail</result></dkim>
      <spf><domain>spoof.example</domain><result>fail</result></spf>
    </auth_results>
  </record>
</feedback>`;

describe("dmarc-report", () => {
  it("derives the organizational domain from the last two labels", () => {
    expect(orgDomain("send.mentorships.huckleberry.art")).toBe("huckleberry.art");
    expect(orgDomain("Huckleberry.Art.")).toBe("huckleberry.art");
    expect(orgDomain("")).toBe("");
  });

  it("parses policy and records, including aligned pass/fail", () => {
    const report = parseDmarcXml(REPORT);

    expect(report.policy).toMatchObject({
      domain: "mentorships.huckleberry.art",
      p: "none",
      sp: "none",
      pct: "100",
    });
    expect(report.records).toHaveLength(2);
    expect(report.records[0]).toMatchObject({
      sourceIp: "203.0.113.10",
      count: 12,
      dkimAligned: true,
      spfAligned: true,
      dmarcPass: true,
    });
    expect(report.records[1]).toMatchObject({
      sourceIp: "198.51.100.7",
      count: 3,
      dkimAligned: false,
      spfAligned: false,
      dmarcPass: false,
    });
  });

  it("aggregates totals and names failing sources", () => {
    const summary = summarizeReports([parseDmarcXml(REPORT)]);

    expect(summary.totals).toMatchObject({
      reports: 1,
      messages: 15,
      passed: 12,
      failed: 3,
    });
    expect(summary.byDomain[0]).toMatchObject({
      domain: "mentorships.huckleberry.art",
      policy: "none",
      messages: 15,
      passed: 12,
      failed: 3,
    });
    expect(summary.failingSources).toHaveLength(1);
    expect(summary.failingSources[0]).toMatchObject({
      sourceIp: "198.51.100.7",
      count: 3,
    });
    expect(summary.failingSources[0].dkim).toEqual(["spoof.example:fail"]);
  });

  it("renders an 80.0% pass rate without collapsing counts", () => {
    const markdown = renderMarkdown(summarizeReports([parseDmarcXml(REPORT)]));
    expect(markdown).toContain("| Messages | 15 |");
    expect(markdown).toContain("| DMARC fail | 3 (20.0%) |");
    expect(markdown).toContain("| 198.51.100.7 | mentorships.huckleberry.art | 3 |");
  });
});
