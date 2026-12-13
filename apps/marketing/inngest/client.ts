import { Inngest } from "inngest";

export const inngest = new Inngest({
  // Marketing must never inherit the platform app id. A copied
  // INNGEST_APP_ID=mentorships-platform in the marketing Vercel project made
  // both serve endpoints register the same Inngest app, producing duplicate
  // (No-change) syncs. Use a marketing-specific env name.
  id: process.env.INNGEST_MARKETING_APP_ID || "mentorships-marketing",
  eventKey: process.env.INNGEST_EVENT_KEY,
});
