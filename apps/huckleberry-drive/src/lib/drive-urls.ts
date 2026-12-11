/**
 * Huckleberry Drive is served as a Next.js multi-zone under the platform
 * domain (`mentorships.huckleberry.art/drive` in production). Everything that
 * builds a link, an invitation redirect, or an API path must go through this
 * module so a zone path never leaks as a root-relative URL.
 *
 * `NEXT_PUBLIC_*` values are inlined at build time, so they are safe to read
 * from both the browser bundle and the edge middleware. The fallbacks point at
 * the canonical production URL; preview and staging deployments override them
 * through Vercel environment variables.
 */

/** Path prefix configured as `basePath` in `next.config.ts`. */
export const DRIVE_BASE_PATH = "/drive";

const DEFAULT_CANONICAL_ORIGIN = "https://mentorships.huckleberry.art";

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

/**
 * Origin that hosts the `/drive` zone. Direct visits to the zone's own
 * deployment hostnames are redirected here.
 */
export const DRIVE_CANONICAL_ORIGIN = trimTrailingSlashes(
  process.env.NEXT_PUBLIC_DRIVE_CANONICAL_ORIGIN || DEFAULT_CANONICAL_ORIGIN
);

/**
 * Absolute base URL of the zone (origin + `/drive`). Used for invitation
 * redirects and share links, which must work outside a browser origin.
 */
export const DRIVE_BASE_URL = trimTrailingSlashes(
  process.env.NEXT_PUBLIC_DRIVE_BASE_URL || `${DRIVE_CANONICAL_ORIGIN}${DRIVE_BASE_PATH}`
);

/** Build an absolute URL on the canonical `/drive` zone. */
export function driveUrl(path: string): string {
  return `${DRIVE_BASE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Prefix a root-relative app path with the zone base path. `fetch("/api/...")`
 * is origin-relative, not basePath-aware, so every client request to a Drive
 * route handler must go through this helper.
 */
export function withDriveBasePath(path: string): string {
  if (!path.startsWith("/")) {
    return path;
  }
  if (isDriveZonePath(path)) {
    return path;
  }
  return `${DRIVE_BASE_PATH}${path}`;
}

/**
 * True when a raw request path (the URL as it arrived, not Next's
 * basePath-stripped `nextUrl.pathname`) is inside the zone.
 */
export function isDriveZonePath(pathname: string): boolean {
  return pathname === DRIVE_BASE_PATH || pathname.startsWith(`${DRIVE_BASE_PATH}/`);
}
