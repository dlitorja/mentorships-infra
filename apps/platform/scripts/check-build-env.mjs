/**
 * Production build guard for `NEXT_PUBLIC_URL`.
 *
 * The 2026 incident: a deploy from a checkout whose `.env.local` held the
 * redacted template pushed `NEXT_PUBLIC_URL="[SENSITIVE]"` into the Trigger.dev
 * project, and every email shipped an unclickable link. Trigger.dev now
 * validates at deploy time; this closes the same gap in the platform build,
 * where `NEXT_PUBLIC_URL` is inlined into every client bundle and every email
 * link.
 *
 * Only enforced when Vercel says this is a production build, so local and CI
 * builds (which legitimately have no public URL) are not blocked.
 */

export function validateProductionUrl(env) {
  if (env.VERCEL_ENV !== "production") {
    return { ok: true, skipped: true };
  }

  const url = env.NEXT_PUBLIC_URL;
  if (!url || !url.trim()) {
    return { ok: false, reason: "missing" };
  }
  if (url.includes("[SENSITIVE]")) {
    return { ok: false, reason: "not_absolute_http_url" };
  }

  // A regex alone accepts `https://?x` or `https://%20`: no host, unusable
  // links. Parse it and require a real http(s) hostname.
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: "not_absolute_http_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "not_absolute_http_url" };
  }
  if (!parsed.hostname || parsed.hostname === "%20") {
    return { ok: false, reason: "not_absolute_http_url" };
  }
  return { ok: true, url };
}

const isDirectRun = () => {
  const entry = process.argv[1];
  return typeof entry === "string" && entry.endsWith("check-build-env.mjs");
};

if (isDirectRun()) {
  const result = validateProductionUrl(process.env);
  if (!result.ok) {
    console.error(
      `[build-env] Refusing a production build: NEXT_PUBLIC_URL is ${result.reason}. ` +
        "Set it to the absolute https URL of the deployment (never the redacted placeholder)."
    );
    process.exit(1);
  }
}
