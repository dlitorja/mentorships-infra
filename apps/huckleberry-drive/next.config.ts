import type { NextConfig } from "next";

if (
  process.env.VERCEL === "1" &&
  process.env.VERCEL_ENV === "production" &&
  !process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
) {
  throw new Error(
    "NEXT_PUBLIC_TURNSTILE_SITE_KEY is required for the Huckleberry Drive production deployment. " +
      "Add it to the Vercel project environment variables and redeploy."
  );
}

const nextConfig: NextConfig = {
  // Drive is a Next.js multi-zone mounted by apps/platform at /drive. The
  // basePath makes routes, _next assets, and public files resolve under the
  // prefix. It must stay in sync with `DRIVE_BASE_PATH` in src/lib/drive-urls.ts.
  basePath: "/drive",
};

export default nextConfig;
