export interface Env {
  // Stripe webhook verification
  STRIPE_WEBHOOK_SECRET: string;

  // Inngest event publishing
  INNGEST_EVENT_KEY: string;
  INNGEST_APP_ID?: string;

  // PayPal webhook verification and API access
  PAYPAL_CLIENT_ID: string;
  PAYPAL_CLIENT_SECRET: string;
  PAYPAL_WEBHOOK_ID?: string; // legacy single id; mode-specific vars win
  PAYPAL_WEBHOOK_ID_LIVE?: string;
  PAYPAL_WEBHOOK_ID_SANDBOX?: string;
  PAYPAL_MODE?: string; // "live" or "sandbox"; defaults to "sandbox"

  // Sandbox-only route credentials. A production deployment (PAYPAL_MODE=live)
  // must set these explicitly so /webhooks/paypal/sandbox can never fall back
  // to the live client id/secret.
  PAYPAL_CLIENT_ID_SANDBOX?: string;
  PAYPAL_CLIENT_SECRET_SANDBOX?: string;

  // Convex HTTP action invocation for Daily.co recording webhooks and share links
  CONVEX_URL: string;

  // Turnstile verification
  TURNSTILE_SECRET_KEY: string;

  // Backblaze B2 (S3-compatible) presigned URLs for Huckleberry Drive
  // share links. Drive keeps the Drive-scoped key; Cloudflare Workers use
  // their own secret names (`B2_ACCESS_KEY_ID` / `B2_SECRET_ACCESS_KEY`
  // hold the same Drive key as Vercel's `B2_KEY_ID` / `B2_APPLICATION_KEY`).
  // See docs/runbooks/b2-credentials.md.
  B2_ENDPOINT: string;
  B2_ACCESS_KEY_ID: string;
  B2_SECRET_ACCESS_KEY: string;
  B2_BUCKET_NAME: string;
  B2_REGION?: string;

  // CORS origins for cross-origin browser requests (e.g. Huckleberry Drive share link downloads)
  ALLOWED_ORIGINS?: string;

  // KV cache for share-link metadata
  SHARE_CACHE_KV_NAMESPACE: KVNamespace;
  SHARE_CACHE_TTL_SECONDS?: string;

  // Internal key used by huckleberry-drive to invalidate share-link KV cache
  SHARE_CACHE_INVALIDATION_KEY?: string;

  // Clerk secret keys used to verify the Convex JWT before trusting its
  // `sub` claim for share-link cache keying. The Worker is shared between
  // `apps/platform` and `apps/huckleberry-drive`, which each have their own
  // Clerk instance. `CLERK_SECRET_KEY` is the huckleberry-drive instance;
  // `CLERK_SECRET_KEY_PLATFORM` is the apps/platform instance (optional,
  // tried first when set).
  CLERK_SECRET_KEY?: string;
  CLERK_SECRET_KEY_PLATFORM?: string;
}
