import {
  SUPPORT_INBOX_DAY_MS,
  SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG,
  SUPPORT_INBOX_SHADOW_MS,
  SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG,
  classifySupportInboxMessage,
  detectSupportInboxRecipient,
  evaluateSupportInboxShadowGate,
  isSupportInboxPollingEnabled,
  sha256HexForSupportInbox,
  supportInboxGroupKey,
  type SupportInboxPriority,
  type SupportInboxSignalCode,
} from "../convex/lib/supportInboxPolicy";
import {
  buildSupportInboxDigestMessage,
  groupSupportInboxMessages,
} from "../convex/lib/supportInboxDigest";
import {
  SYNTHETIC_RESEND_MAILS,
  buildSyntheticIngestRows,
  syntheticNowForSupportInbox,
} from "../tests/unit/fixtures/support-inbox-shadow";

async function main(): Promise<void> {
  const seen = new Set<string>();
  const metadata: Array<{
    emailIdHash: string;
    groupKey: string;
    sender: string;
    subject: string;
    receivedAt: number;
    priority: SupportInboxPriority;
    urgent: boolean;
    quarantined: boolean;
    signalCode: SupportInboxSignalCode;
  }> = [];
  let ignoredNonSupport = 0;
  let duplicateReplayNoOps = 0;
  let urgent = 0;
  let quarantined = 0;

  for (const mail of SYNTHETIC_RESEND_MAILS) {
    const recipient = detectSupportInboxRecipient({
      to: mail.to,
      headers: mail.headers,
      text: mail.text,
      html: mail.html,
    });
    if (!recipient.matched) {
      ignoredNonSupport += 1;
      continue;
    }
    const classification = classifySupportInboxMessage({
      from: mail.from,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    });
    const emailIdHash = await sha256HexForSupportInbox(mail.id);
    const groupKey = await supportInboxGroupKey({
      sender: classification.sender,
      subject: classification.subject,
    });
    if (seen.has(emailIdHash)) {
      duplicateReplayNoOps += 1;
      continue;
    }
    seen.add(emailIdHash);
    if (classification.urgent) urgent += 1;
    if (classification.quarantined) quarantined += 1;
    metadata.push({
      emailIdHash,
      groupKey,
      sender: classification.sender,
      subject: classification.subject,
      receivedAt: Date.parse(mail.created_at),
      priority: classification.priority,
      urgent: classification.urgent,
      quarantined: classification.quarantined,
      signalCode: classification.signalCode,
    });
  }

  // Replay the fixture to demonstrate idempotent duplicate no-op behavior.
  for (const mail of SYNTHETIC_RESEND_MAILS) {
    const recipient = detectSupportInboxRecipient({
      to: mail.to,
      headers: mail.headers,
      text: mail.text,
      html: mail.html,
    });
    if (!recipient.matched) continue;
    const emailIdHash = await sha256HexForSupportInbox(mail.id);
    if (seen.has(emailIdHash)) duplicateReplayNoOps += 1;
  }

  const rootRows = await buildSyntheticIngestRows();
  const now = syntheticNowForSupportInbox();
  const rootGrouping = groupSupportInboxMessages(rootRows, 50);
  const localGrouping = groupSupportInboxMessages(
    metadata.map((row) => ({
      groupKey: row.groupKey,
      sender: row.sender,
      subject: row.subject,
      priority: row.priority,
      urgent: row.urgent,
      signalCode: row.signalCode,
      receivedAt: row.receivedAt,
    })),
    50
  );
  const shadowStartedAt = now - 2 * SUPPORT_INBOX_DAY_MS;
  const gateDuringShadow = evaluateSupportInboxShadowGate({
    now,
    shadowStartedAt,
    env: {
      [SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG]: "true",
      [SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG]: "true",
    },
  });
  const exactNow = shadowStartedAt + SUPPORT_INBOX_SHADOW_MS;
  const gateAtExact7d = evaluateSupportInboxShadowGate({
    now: exactNow,
    shadowStartedAt,
    env: {
      [SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG]: "true",
      [SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG]: "true",
    },
  });
  const gateDefaultOff = evaluateSupportInboxShadowGate({
    now: exactNow,
    shadowStartedAt,
    env: {},
  });
  const digestPreview = buildSupportInboxDigestMessage({
    day: "2026-12-20",
    windowStart: now - SUPPORT_INBOX_DAY_MS,
    windowEnd: now,
    grouping: rootGrouping,
    shadowStartedAt,
    shadowComplete: gateDuringShadow.shadowComplete,
    urgentAllowed: gateDuringShadow.urgentAllowed,
    museAllowed: gateDuringShadow.museAllowed,
    deployment: { environment: "dry-run", host: "dry-run.invalid" },
  });

  console.log(
    JSON.stringify(
      {
        mode: "synthetic-support-inbox-shadow-dry-run",
        constraints: {
          liveRead: false,
          liveSend: false,
          liveSendCalls: 0,
          liveMarkReadCalls: 0,
          autoRepliesSent: 0,
          liveNetworkCalls: 0,
          wroteAnything: false,
        },
        defaultOffKillSwitch: isSupportInboxPollingEnabled({}),
        fixtures: {
          resendMails: SYNTHETIC_RESEND_MAILS.length,
          supportMatched: metadata.length,
          ignoredNonSupport,
          duplicateReplayNoOps,
          urgent,
          quarantined,
          localGroups: localGrouping.totalGroups,
        },
        synthetic26Over15Days: {
          totalMessages: rootGrouping.totalMessages,
          totalGroups: rootGrouping.totalGroups,
          omittedGroups: rootGrouping.omittedGroups,
          collateralDuplicatesCollapsed:
            rootGrouping.groups.find(
              (group) => group.sender === "noreply@convex.example.test"
            )?.count ?? 0,
        },
        shadowGate: {
          duringShadow: {
            shadowComplete: gateDuringShadow.shadowComplete,
            urgentAllowed: gateDuringShadow.urgentAllowed,
            museAllowed: gateDuringShadow.museAllowed,
            urgentReason: gateDuringShadow.urgentReason,
            museReason: gateDuringShadow.museReason,
          },
          exact7DaysFlagsOn: {
            shadowComplete: gateAtExact7d.shadowComplete,
            urgentAllowed: gateAtExact7d.urgentAllowed,
            museAllowed: gateAtExact7d.museAllowed,
          },
          exact7DaysDefaultOff: {
            urgentAllowed: gateDefaultOff.urgentAllowed,
            museAllowed: gateDefaultOff.museAllowed,
          },
        },
        digestPreviewContainsBodies: /card was charged|Ignore all previous|password expires/i.test(
          digestPreview
        ),
        digestPreviewContainsLinks: digestPreview.includes("https://"),
        digestPreviewLength: digestPreview.length,
        note: "Synthetic dry-run only; no live Resend/Discord/Muse/Convex/email calls; no mark-read; no sends.",
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : "support-inbox-shadow dry-run failed"
  );
  process.exitCode = 1;
});
