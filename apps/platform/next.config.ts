import type { NextConfig } from "next";

const DRIVE_PATH_PREFIX = "/drive";

/**
 * Hostnames that the Drive project redirects to the canonical `/drive` path
 * (`apps/huckleberry-drive/vercel.json`). The platform rewrite must not target
 * one of them or every proxied request would be redirected back and loop.
 */
const DRIVE_REDIRECT_HOSTS = new Set([
  "drive.huckleberry.art",
  "mentorships-infra-huckleberry-drive.vercel.app",
]);

/**
 * Huckleberry Drive is a separate Vercel project deployed as a Next.js
 * multi-zone. When `DRIVE_ZONE_URL` is set (the zone's branch/deployment URL,
 * no trailing slash) the platform app proxies `/drive/*` to it.
 *
 * The zone is only mounted when the variable is present: staging has its own
 * Clerk instance and Convex deployment, so pointing a staging build at the
 * production zone would be worse than leaving `/drive` unmounted. See
 * `docs/runbooks/huckleberry-drive-path-zone.md`.
 */
function resolveDriveZoneUrl(): string | null {
  const raw = process.env.DRIVE_ZONE_URL?.trim();
  if (!raw) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`DRIVE_ZONE_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`DRIVE_ZONE_URL must be http(s): ${raw}`);
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new Error(
      `DRIVE_ZONE_URL must be an origin with no path (got ${url.pathname}); ` +
        "the rewrite appends /drive itself."
    );
  }
  if (DRIVE_REDIRECT_HOSTS.has(url.hostname)) {
    throw new Error(
      `DRIVE_ZONE_URL must be the Drive branch/deployment alias, not ${url.hostname}: ` +
        "that host redirects to /drive and would loop with this rewrite."
    );
  }
  return raw.replace(/\/+$/, "");
}

const nextConfig: NextConfig = {
  reactStrictMode: true,

  // Transpile packages from the monorepo
  transpilePackages: ["@mentorships/payments", "@mentorships/ui"],

  // Allow Next.js Image Optimization for Convex Storage URLs
  // Context7 docs: use images.remotePatterns with wildcard subdomains
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.convex.cloud",
        port: "",
        pathname: "/**",
      },
    ],
  },

  // Keep the staging custom environment out of search indexes. Production and
  // previews are untouched: Vercel exposes the custom environment name in
  // VERCEL_TARGET_ENV (VERCEL_ENV stays "preview" for staging).
  async headers() {
    if (process.env.VERCEL_TARGET_ENV !== "staging") {
      return [];
    }
    return [
      {
        source: "/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
    ];
  },

  // Multi-zone mount for Huckleberry Drive. Requests keep the platform origin
  // (so the Clerk `__session` cookie and the 90-day session carry over) and
  // are proxied to the Drive deployment, which serves the same `/drive` prefix
  // through its own basePath.
  async rewrites() {
    const driveZoneUrl = resolveDriveZoneUrl();
    if (!driveZoneUrl) {
      return [];
    }
    return [
      {
        source: DRIVE_PATH_PREFIX,
        destination: `${driveZoneUrl}${DRIVE_PATH_PREFIX}`,
      },
      {
        source: `${DRIVE_PATH_PREFIX}/:path*`,
        destination: `${driveZoneUrl}${DRIVE_PATH_PREFIX}/:path*`,
      },
    ];
  },
};

export default nextConfig;
